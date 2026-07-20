import 'server-only'

import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { DraftRevision } from './draft-revision-store'
import {
  resolveGeneratedCodeSandbox,
  sandboxFailureSummary,
  sandboxLimitsForBuild,
  type SandboxAdapter,
  type SandboxLimits,
  type SandboxSuccess,
} from './generated-code-sandbox'
import {
  resolveProjectContract,
  type ProjectKind,
  type PublishRejectionReason,
} from './project-contract.mjs'

type BundleLearnLoopDraftInput = {
  /**
   * The exact immutable revision to build. Bundling never re-reads live draft
   * state, so what is built here is what was validated and persisted. The
   * revision also carries the declared project kind, which the gate proves —
   * it is never inferred from the file tree.
   */
  revision: DraftRevision
  title: string
  tempParentDir?: string
  /**
   * The isolation backend generated code runs behind. Injectable so tests and
   * local development can stand a fake in front of the same contract; there is
   * no path that executes generated code without one.
   */
  sandbox?: SandboxAdapter
}

type ViteBuildError = Error & {
  frame?: string
  plugin?: string
  id?: string
}

type WorkerResult = {
  ok: boolean
  error?: string
}

type PublishGateWorkerResult = {
  ok: boolean
  reason?: PublishRejectionReason
  kind?: ProjectKind
  errors?: string[]
  gameCount?: number
  fatal?: boolean
}

/** One headline per named rejection reason, written for the agent to act on. */
const REJECTION_HEADLINES: Record<PublishRejectionReason, string> = {
  'unknown-kind':
    'This game was not published: the declared game kind is not one this studio can build.',
  'entry-missing':
    'This game was not published: its canonical content file was never written.',
  'entry-load-failed':
    'This game was not published: its content file could not be loaded, so nothing could be checked.',
  'missing-export':
    'This game was not published: its content file exported no game data.',
  'cross-kind':
    'This game was not published: the declared kind and the authored data are for different engines.',
  'validator-unavailable':
    'This game was not published: the validator for this kind is unavailable, so validity could not be proven.',
  'validator-failed':
    'This game cannot be completed by a player and was not published.',
}

const REJECTION_NEXT_STEP: Record<PublishRejectionReason, string> = {
  'unknown-kind': 'Publish with a supported kind.',
  'entry-missing': 'Write the entry file with writeLearnLoopFiles, then retry:',
  'entry-load-failed': 'Fix the error below, then retry:',
  'missing-export': 'Export the game data from the entry file, then retry:',
  'cross-kind': 'Publish with the matching kind, or rewrite the entry:',
  'validator-unavailable': 'Report this — it is a platform problem, not a game problem:',
  'validator-failed':
    'Fix the game so every stage and the correct conclusion are reachable:',
}

/**
 * Thrown when the fail-closed publish gate refuses a draft. Carries the named
 * reason plus the specific errors so the agent can fix one concrete problem.
 */
export class LearnLoopSolvabilityError extends Error {
  readonly errors: string[]
  readonly reason: PublishRejectionReason

  constructor(errors: string[], reason: PublishRejectionReason = 'validator-failed') {
    super(
      [
        REJECTION_HEADLINES[reason] ?? REJECTION_HEADLINES['validator-failed'],
        REJECTION_NEXT_STEP[reason] ?? REJECTION_NEXT_STEP['validator-failed'],
        ...errors.map((error) => `- ${error}`),
      ].join('\n'),
    )
    this.name = 'LearnLoopSolvabilityError'
    this.errors = errors
    this.reason = reason
  }
}

function findWorkspaceRoot() {
  const candidates = [process.cwd(), path.resolve(process.cwd(), '..')]

  for (const candidate of candidates) {
    const coreRoot = path.join(candidate, 'packages', 'learn-loop-core')

    try {
      statSync(path.join(coreRoot, 'package.json'))
      return candidate
    } catch {
      // Try the next likely root.
    }
  }

  throw new Error('Could not find packages/learn-loop-core from the app working directory')
}

function findAppRoot() {
  const candidates = [process.cwd(), path.join(findWorkspaceRoot(), 'my-app')]

  for (const candidate of candidates) {
    try {
      statSync(path.join(candidate, 'package.json'))
      statSync(path.join(candidate, 'lib', 'agent', 'learn-loop-bundler-worker.mjs'))
      return candidate
    } catch {
      // Try the next likely app root.
    }
  }

  throw new Error('Could not find my-app root from the current working directory')
}

function defaultIndexHtml(title: string) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(title)}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

async function writeDraftToTempProject({
  tempDir,
  title,
  fileMap,
}: {
  tempDir: string
  title: string
  fileMap: Record<string, string>
}) {
  await writeFile(
    path.join(tempDir, 'package.json'),
    JSON.stringify({ type: 'module', private: true }, null, 2),
  )

  const files = {
    ...fileMap,
    'index.html': fileMap['index.html'] ?? defaultIndexHtml(title),
  }

  await Promise.all(
    Object.entries(files).map(async ([filePath, content]) => {
      const absolutePath = path.join(tempDir, filePath)
      await mkdir(path.dirname(absolutePath), { recursive: true })
      await writeFile(absolutePath, content)
    }),
  )
}

async function runViteBundleWorker({
  appRoot,
  workspaceRoot,
  tempDir,
  distDir,
  outputPath,
  sandbox,
  limits,
}: {
  appRoot: string
  workspaceRoot: string
  tempDir: string
  distDir: string
  outputPath: string
  sandbox: SandboxAdapter
  limits: SandboxLimits
}) {
  const result = await sandbox.run({
    label: 'game bundler',
    entry: path.join(appRoot, 'lib', 'agent', 'learn-loop-bundler-worker.mjs'),
    payload: { appRoot, workspaceRoot, tempDir, distDir, outputPath },
    cwd: appRoot,
    limits,
  })

  if (!result.ok) {
    // A sandbox-level failure (killed, over budget, never started) is reported
    // only through its safe summary — no host paths, no stack, no vendor text.
    throw new Error(sandboxFailureSummary(result))
  }

  const stdout = result.stdout.trim()

  if (stdout) {
    let workerResult: WorkerResult | undefined
    try {
      workerResult = JSON.parse(stdout) as WorkerResult
    } catch {
      workerResult = undefined
    }

    if (workerResult) {
      if (workerResult.ok) {
        return
      }
      throw new Error(workerResult.error || 'Learn Loop Vite worker failed')
    }
  }

  const stderr = result.stderr.trim()
  if (stderr) {
    throw new Error(stderr)
  }

  if (result.exitCode === 0) {
    return
  }

  throw new Error('Learn Loop Vite worker produced no result')
}

function parseSolvabilityWorkerStdout(
  stdout: string,
): PublishGateWorkerResult {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return {
      ok: false,
      fatal: true,
      errors: ['Learn Loop publish gate produced no output'],
    }
  }
  try {
    return JSON.parse(trimmed) as PublishGateWorkerResult
  } catch {
    return {
      ok: false,
      fatal: true,
      errors: ['Learn Loop publish gate produced unparseable output'],
    }
  }
}

/**
 * Reads the gate's own protocol result out of a completed execution. The
 * sandbox reports whether code *ran*; only this decides what it proved.
 */
function readGateResult(execution: SandboxSuccess): PublishGateWorkerResult {
  const stdout = execution.stdout.trim()

  if (stdout) {
    return parseSolvabilityWorkerStdout(stdout)
  }

  return {
    ok: false,
    fatal: true,
    errors: [
      execution.stderr.trim() || 'Learn Loop publish gate failed before producing JSON',
    ],
  }
}

async function runLearnLoopPublishGate({
  appRoot,
  workspaceRoot,
  tempDir,
  kind,
  sandbox,
  limits,
}: {
  appRoot: string
  workspaceRoot: string
  tempDir: string
  kind: ProjectKind
  sandbox: SandboxAdapter
  limits: SandboxLimits
}) {
  const execution = await sandbox.run({
    label: 'publish gate',
    entry: path.join(appRoot, 'lib', 'agent', 'learn-loop-solvability-worker.mjs'),
    payload: { appRoot, workspaceRoot, tempDir, kind },
    cwd: appRoot,
    limits,
  })

  // Still fail-closed: a sandbox that killed or never started the gate proved
  // nothing, so the draft is not publishable — and the refusal carries only the
  // sandbox's safe summary.
  if (!execution.ok) {
    throw new LearnLoopSolvabilityError(
      [sandboxFailureSummary(execution)],
      'entry-load-failed',
    )
  }

  const result = readGateResult(execution)

  // The default is "not publishable": anything other than an explicit ok is a
  // refusal, including output we could not read.
  if (result.ok === true) {
    return
  }

  throw new LearnLoopSolvabilityError(
    result.errors ?? [
      result.fatal
        ? 'Learn Loop publish gate failed before it could validate the draft'
        : 'This game is not publishable',
    ],
    result.reason ?? 'entry-load-failed',
  )
}

export function formatLearnLoopBuildError(error: unknown) {
  if (error instanceof LearnLoopSolvabilityError) {
    return error.message
  }

  if (!(error instanceof Error)) {
    return String(error)
  }

  const viteError = error as ViteBuildError
  const details = [viteError.message]

  if (viteError.id) {
    details.push(`File: ${viteError.id}`)
  }

  if (viteError.plugin) {
    details.push(`Plugin: ${viteError.plugin}`)
  }

  if (viteError.frame) {
    details.push(viteError.frame)
  }

  return details.join('\n')
}

export async function bundleLearnLoopDraft({
  revision,
  title,
  tempParentDir = os.tmpdir(),
  sandbox = resolveGeneratedCodeSandbox(),
}: BundleLearnLoopDraftInput) {
  const kind = revision.projectKind

  // Resolving the contract up front means an unbuildable kind fails before any
  // temp project is written, not deep inside the worker.
  resolveProjectContract(kind)

  const fileMap = revision.files

  if (Object.keys(fileMap).length === 0) {
    throw new Error('Cannot bundle Learn Loop draft with no files')
  }

  const workspaceRoot = findWorkspaceRoot()
  const appRoot = findAppRoot()
  const tempDir = await realpath(await mkdtemp(path.join(tempParentDir, 'learn-loop-build-')))
  const distDir = path.join(tempDir, 'dist')
  const outputPath = path.join(tempDir, 'bundle.html')

  // The temp build directory is the only writable path any execution gets, and
  // it is removed in the `finally` below whatever happens.
  const limits = sandboxLimitsForBuild(tempDir)

  try {
    await writeDraftToTempProject({ tempDir, title, fileMap })

    await runLearnLoopPublishGate({
      appRoot,
      workspaceRoot,
      tempDir,
      kind,
      sandbox,
      limits,
    })

    await runViteBundleWorker({
      appRoot,
      workspaceRoot,
      tempDir,
      distDir,
      outputPath,
      sandbox,
      limits,
    })

    return await readFile(outputPath, 'utf8')
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

export async function listTempLearnLoopBuildDirs(tempParentDir: string) {
  const entries = await readdir(tempParentDir, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('learn-loop-build-'))
    .map((entry) => entry.name)
    .sort()
}
