import 'server-only'

import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import type { DraftRevision } from './draft-revision-store'
import {
  resolveProjectContract,
  type ProjectKind,
  type PublishRejectionReason,
} from './project-contract.mjs'

const execFileAsync = promisify(execFile)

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
}: {
  appRoot: string
  workspaceRoot: string
  tempDir: string
  distDir: string
  outputPath: string
}) {
  const workerPath = path.join(appRoot, 'lib', 'agent', 'learn-loop-bundler-worker.mjs')

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        workerPath,
        JSON.stringify({
          appRoot,
          workspaceRoot,
          tempDir,
          distDir,
          outputPath,
        }),
      ],
      {
        cwd: appRoot,
        maxBuffer: 1024 * 1024,
      },
    )

    const result = JSON.parse(stdout || '{"ok":true}') as WorkerResult

    if (!result.ok) {
      throw new Error(result.error || 'Learn Loop Vite worker failed')
    }
  } catch (error) {
    if (error instanceof Error && 'stdout' in error) {
      const stdout = String((error as Error & { stdout?: unknown }).stdout ?? '').trim()
      if (stdout) {
        let result: WorkerResult | undefined
        try {
          result = JSON.parse(stdout) as WorkerResult
        } catch {
          result = undefined
        }

        if (result && !result.ok && result.error) {
          throw new Error(result.error)
        }
      }
    }

    if (error instanceof Error && 'stderr' in error) {
      const stderr = String((error as Error & { stderr?: unknown }).stderr ?? '').trim()
      if (stderr) {
        throw new Error(stderr)
      }
    }

    throw error
  }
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

async function runLearnLoopPublishGate({
  appRoot,
  workspaceRoot,
  tempDir,
  kind,
}: {
  appRoot: string
  workspaceRoot: string
  tempDir: string
  kind: ProjectKind
}) {
  const workerPath = path.join(appRoot, 'lib', 'agent', 'learn-loop-solvability-worker.mjs')

  let result: PublishGateWorkerResult

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [workerPath, JSON.stringify({ appRoot, workspaceRoot, tempDir, kind })],
      { cwd: appRoot, maxBuffer: 1024 * 1024 },
    )
    result = parseSolvabilityWorkerStdout(stdout)
  } catch (error) {
    if (error instanceof Error && 'stdout' in error) {
      const execError = error as Error & { stdout?: unknown; stderr?: unknown }
      const stdout = String(execError.stdout ?? '').trim()
      result = stdout
        ? parseSolvabilityWorkerStdout(stdout)
        : {
            ok: false,
            fatal: true,
            errors: [
              String(execError.stderr ?? '').trim() ||
                execError.message ||
                'Learn Loop publish gate failed before producing JSON',
            ],
          }
    } else {
      result = {
        ok: false,
        fatal: true,
        errors: [error instanceof Error ? error.message : String(error)],
      }
    }
  }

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

  try {
    await writeDraftToTempProject({ tempDir, title, fileMap })

    await runLearnLoopPublishGate({ appRoot, workspaceRoot, tempDir, kind })

    await runViteBundleWorker({
      appRoot,
      workspaceRoot,
      tempDir,
      distDir,
      outputPath,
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
