import 'server-only'

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { DraftRevision } from './draft-revision-store'
import {
  assertExecutorAllowed,
  getReleaseConfiguration,
} from '../config/release-configuration'
import { createGateChannelKey, openGateEnvelope } from './gate-channel.mjs'
import {
  resolveGeneratedCodeSandbox,
  sandboxFailureSummary,
  sandboxLimitsForBuild,
  type SandboxAdapter,
  type SandboxLimits,
  type SandboxResult,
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

/**
 * What the *untrusted* extraction pass reports back. Every field is a claim
 * about what was seen, never a verdict — there is deliberately no `ok` here for
 * a draft to set.
 */
type DraftObservation = {
  fatal?: string
  kind?: ProjectKind
  entryFound?: boolean
  loadError?: string | null
  entryGames?: unknown[]
  entryCrossKindCount?: number
  secondaryGames?: unknown[]
  unserialisableCount?: number
}

/** What the *trusted* judging pass — which never runs generated code — decided. */
type PublishVerdict = {
  ok: boolean
  reason?: PublishRejectionReason
  kind?: ProjectKind
  errors?: string[]
  gameCount?: number
}

type BundleWorkerReport = {
  ok: boolean
  error?: string
  artifactSha256?: string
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

/**
 * Runs one worker and recovers the report it sealed with `key`.
 *
 * The sandbox says whether code *ran*. This says whether trusted harness code
 * inside it actually spoke — a draft that seizes the streams, exits early, or
 * prints its own convincing JSON produces no verifiable seal, and every one of
 * those lands on a refusal.
 */
async function runSealedWorker({
  sandbox,
  label,
  entry,
  payload,
  cwd,
  limits,
  privateRequest,
}: {
  sandbox: SandboxAdapter
  label: string
  entry: string
  payload: unknown
  cwd: string
  limits: SandboxLimits
  privateRequest?: Record<string, unknown>
}): Promise<
  | { ok: true; report: unknown }
  | { ok: false; sandboxFailure: true; reason: string }
  | { ok: false; sandboxFailure: false; reason: string }
> {
  const key = createGateChannelKey()

  const execution: SandboxResult = await sandbox.run({
    label,
    entry,
    payload,
    // Only ever reaches the worker's stdin, which its harness drains and closes
    // before resolving a single generated module.
    stdin: JSON.stringify({ key, ...privateRequest }),
    cwd,
    limits,
  })

  if (!execution.ok) {
    return { ok: false, sandboxFailure: true, reason: sandboxFailureSummary(execution) }
  }

  // Only stdout carries the seal. stderr is read for nothing but diagnostics,
  // and never for a decision.
  const opened = openGateEnvelope(key, execution.stdout)

  if (!opened.ok) {
    return { ok: false, sandboxFailure: false, reason: `The ${label} ${opened.reason}.` }
  }

  return { ok: true, report: opened.data }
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
  const result = await runSealedWorker({
    sandbox,
    label: 'game bundler',
    entry: path.join(appRoot, 'lib', 'agent', 'learn-loop-bundler-worker.mjs'),
    payload: { appRoot, workspaceRoot, tempDir, distDir, outputPath },
    cwd: appRoot,
    limits,
  })

  if (!result.ok) {
    // A sandbox-level failure (killed, over budget, never started) is reported
    // only through its safe summary — no host paths, no stack, no vendor text.
    throw new Error(result.reason)
  }

  const report = (result.report ?? {}) as BundleWorkerReport

  if (report.ok !== true) {
    throw new Error(report.error || 'Learn Loop Vite worker failed')
  }

  if (typeof report.artifactSha256 !== 'string' || !report.artifactSha256) {
    throw new Error('Learn Loop Vite worker did not fingerprint its artifact')
  }

  return report.artifactSha256
}

/**
 * Stage 1: ask the untrusted extraction pass what is in the draft, then decide
 * the structural questions here, in the parent, from data — not from anything
 * the draft's own process claimed about itself.
 */
async function extractDraftObservation({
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
}): Promise<DraftObservation> {
  const result = await runSealedWorker({
    sandbox,
    label: 'publish gate',
    entry: path.join(appRoot, 'lib', 'agent', 'learn-loop-extract-worker.mjs'),
    payload: { appRoot, workspaceRoot, tempDir, kind },
    cwd: appRoot,
    limits,
  })

  if (!result.ok) {
    throw new LearnLoopSolvabilityError([result.reason], 'entry-load-failed')
  }

  const observation = result.report

  if (!observation || typeof observation !== 'object') {
    throw new LearnLoopSolvabilityError(
      ['The publish gate reported nothing it could be judged on.'],
      'entry-load-failed',
    )
  }

  return observation as DraftObservation
}

/**
 * Stage 2: hand the extracted, inert game data to a process that has never run
 * generated code, and let *it* run the kind's validator (and, for SandboxLab,
 * the winnability solver). Its verdict is the only "ok" anyone trusts.
 */
async function judgeExtractedGames({
  appRoot,
  workspaceRoot,
  kind,
  games,
  sandbox,
  limits,
}: {
  appRoot: string
  workspaceRoot: string
  kind: ProjectKind
  games: unknown[]
  sandbox: SandboxAdapter
  limits: SandboxLimits
}): Promise<PublishVerdict> {
  const result = await runSealedWorker({
    sandbox,
    label: 'publish gate judge',
    entry: path.join(appRoot, 'lib', 'agent', 'learn-loop-judge-worker.mjs'),
    payload: { label: 'judge' },
    cwd: appRoot,
    limits,
    // The games travel on stdin rather than argv: they are arbitrarily large,
    // and argv has a hard platform limit that a big game would silently hit.
    privateRequest: { appRoot, workspaceRoot, kind, games },
  })

  if (!result.ok) {
    return { ok: false, reason: 'validator-unavailable', errors: [result.reason] }
  }

  const verdict = (result.report ?? {}) as PublishVerdict

  if (verdict.ok !== true) {
    return {
      ...verdict,
      ok: false,
      reason: verdict.reason ?? 'validator-unavailable',
      errors: verdict.errors ?? ['This game is not publishable'],
    }
  }

  return verdict
}

/**
 * The fail-closed publish gate.
 *
 * The draft is evaluated in one process and judged in another, and the two
 * never share a channel: the evaluating process can only describe what it saw,
 * sealed with a key it received on a stream it consumed before the draft
 * existed in its realm. Every ambiguity below — an unreadable report, a
 * half-serialisable game, a missing verdict — resolves to a refusal.
 */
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
  const contract = resolveProjectContract(kind)
  const observation = await extractDraftObservation({
    appRoot,
    workspaceRoot,
    tempDir,
    kind,
    sandbox,
    limits,
  })

  if (observation.fatal) {
    throw new LearnLoopSolvabilityError([observation.fatal], 'entry-load-failed')
  }

  // 1. The one canonical entry must exist.
  if (observation.entryFound !== true) {
    throw new LearnLoopSolvabilityError(
      [
        `A ${contract.kindLabel} game must define its content in "${contract.entryPath}", but that file was not written.`,
      ],
      'entry-missing',
    )
  }

  // 2. It must load. A failure here is fatal, never skipped.
  if (typeof observation.loadError === 'string') {
    throw new LearnLoopSolvabilityError(
      [`The entry file "${contract.entryPath}" could not be loaded: ${observation.loadError}`],
      'entry-load-failed',
    )
  }

  // A game that would not survive the crossing intact is never guessed at.
  if ((observation.unserialisableCount ?? 0) > 0) {
    throw new LearnLoopSolvabilityError(
      [
        `The entry file "${contract.entryPath}" exports game data that could not be read as plain data, so it could not be checked.`,
      ],
      'entry-load-failed',
    )
  }

  // 3. It must not hold the other engine's data. Re-derived here from the data
  // itself, so the count the extractor reported is only a hint.
  const entryGames = (observation.entryGames ?? []).filter(contract.matchesShape)
  const crossKind = (observation.entryGames ?? [])
    .concat(observation.secondaryGames ?? [])
    .filter(contract.matchesOppositeShape)

  if (crossKind.length > 0 || (observation.entryCrossKindCount ?? 0) > 0) {
    throw new LearnLoopSolvabilityError(
      [
        `"${contract.entryPath}" was published as kind "${contract.kind}" (${contract.kindLabel}), but it exports "${contract.oppositeKind}" data. Publish it as "${contract.oppositeKind}", or rewrite the entry for this engine.`,
      ],
      'cross-kind',
    )
  }

  // 4. It must export the expected shape at least once.
  if (entryGames.length === 0) {
    throw new LearnLoopSolvabilityError(
      [
        `"${contract.entryPath}" did not export ${contract.expectedExport}. Nothing was validated, so nothing can be published.`,
      ],
      'missing-export',
    )
  }

  const games = entryGames.concat(
    (observation.secondaryGames ?? []).filter(contract.matchesShape),
  )

  // 5. Every game must pass this kind's validator — decided elsewhere.
  const verdict = await judgeExtractedGames({
    appRoot,
    workspaceRoot,
    kind,
    games,
    sandbox,
    limits,
  })

  if (verdict.ok === true) {
    return
  }

  throw new LearnLoopSolvabilityError(
    verdict.errors ?? ['This game is not publishable'],
    verdict.reason ?? 'validator-unavailable',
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

  // Fail closed: production refuses a non-isolated executor before any
  // generated code is written or run. Local and preview allow the child-process
  // sandbox for development.
  assertExecutorAllowed(getReleaseConfiguration(), sandbox)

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

    const artifactSha256 = await runViteBundleWorker({
      appRoot,
      workspaceRoot,
      tempDir,
      distDir,
      outputPath,
      sandbox,
      limits,
    })

    // `bundle.html` lives in the one directory generated code could write to,
    // and the local backend cannot guarantee that a detached descendant died
    // with its parent. So the bytes that get published are the bytes whose
    // digest the bundler sealed: anything that rewrote the file after the build
    // finished changes the hash and is refused, never shipped.
    const artifact = await readFile(outputPath)

    if (createHash('sha256').update(artifact).digest('hex') !== artifactSha256) {
      throw new Error(
        'The built game was modified after it was produced and was not published.',
      )
    }

    return artifact.toString('utf8')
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
