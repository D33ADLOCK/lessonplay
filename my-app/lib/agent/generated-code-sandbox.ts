import 'server-only'

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { getReleaseConfiguration } from '../config/release-configuration'
import { createVercelSandbox } from './sandbox/vercel-sandbox'

const execFileAsync = promisify(execFile)

/**
 * The one boundary generated code is allowed to execute behind.
 *
 * Building a generated game means *running* generated modules: the publish gate
 * SSR-loads the entry, and the bundler asks Vite to evaluate it. Both are
 * untrusted code paths. This module is the single seam they go through, so the
 * isolation mechanism can be swapped without touching gate or bundler logic.
 *
 * ## The build session
 *
 * A build is not one execution; it is several (extract, judge, bundle) against
 * one shared project tree, followed by reading one artifact out. A local child
 * process can share the host filesystem across those steps, but an isolated
 * microVM cannot — its filesystem lives on the far side of a boundary. So the
 * seam is a *session*: {@link SandboxAdapter.openBuild} stands up an environment
 * holding a versioned runtime and the writable project, hands back a
 * {@link SandboxBuild} that runs workers and reads the artifact, and is torn
 * down in a `finally`. The caller learns where the runtime and project live from
 * `appRoot` / `workspaceRoot` / `projectDir`; it never assumes a monorepo
 * layout, so the same call site drives a local temp dir or a remote microVM.
 *
 * See `generated-code-sandbox.md` (next to this file) for the review guide,
 * what a real backend must satisfy, and the required security review. Read
 * `createLocalChildProcessSandbox` there too: the default local backend is a
 * plain child process and is NOT isolation.
 */

/** Every property a real isolation backend is expected to provide. */
export type SandboxGuarantee =
  | 'no-secrets-in-environment'
  | 'read-only-filesystem'
  | 'network-disabled'
  | 'cpu-limit'
  | 'memory-limit'
  | 'process-limit'
  | 'time-limit'
  | 'restricted-imports'
  | 'output-size-cap'
  | 'temp-dir-cleanup'
  | 'descendant-teardown'

/**
 * The policy, as data. A backend does not get to invent its own limits: it is
 * handed these and either enforces them or declares (via `guarantees`) that it
 * does not.
 */
export type SandboxLimits = {
  /** Wall-clock budget for one execution. */
  readonly timeoutMs: number
  /** Hard cap on bytes the execution may hand back, per stream. */
  readonly maxOutputBytes: number
  readonly maxMemoryMb: number
  readonly maxProcesses: number
  readonly maxCpuCores: number
  readonly network: 'disabled' | 'enabled'
  /**
   * The filesystem contract: everything is read-only except the listed paths,
   * which in practice is only the throwaway build directory.
   */
  readonly filesystem: {
    readonly readOnly: boolean
    readonly writablePaths: readonly string[]
  }
  /** Module specifiers the execution may import. `declared-only` means the app's own build toolchain and nothing else. */
  readonly imports: 'declared-only' | 'unrestricted'
  /**
   * The complete set of host environment variable names allowed through. It is
   * an allowlist by construction, so a new secret in the app's environment can
   * never silently become visible to generated code.
   */
  readonly environmentAllowlist: readonly string[]
}

/** One execution request within a build. `payload` is the only caller data that crosses the boundary. */
export type SandboxRequest = {
  /** Human-readable name of the step, used verbatim in failure reasons. */
  readonly label: string
  /** Absolute path of the declared entry to execute. Never generated code itself. */
  readonly entry: string
  /** JSON-serialisable input. Nothing else — no env, no handles, no closures. */
  readonly payload: unknown
  /**
   * The parent's private request for this execution, delivered on a channel the
   * generated code cannot read back.
   *
   * `payload` lands in `argv`, which generated code running inside the execution
   * can read straight back out of its own process — as it can `env`. So the
   * publish gate's per-run signing key travels here instead. A local child
   * process receives it on stdin, drained and closed before anything untrusted
   * is evaluated; an isolated adapter with no stdin writes it to a file the
   * worker reads and unlinks first (see `GATE_CHANNEL_REQUEST_PATH_ENV`). Never
   * put a host secret here: it is only private *from the generated code*.
   */
  readonly stdin?: string
  /** Working directory for the execution. */
  readonly cwd: string
  readonly limits: SandboxLimits
}

export type SandboxFailureKind =
  | 'timeout'
  | 'memory-limit'
  | 'output-limit'
  | 'process-limit'
  | 'start-failed'
  | 'crashed'

/**
 * The execution ran to completion inside the sandbox. `exitCode` and the
 * streams are the *execution's* own protocol result — interpreting them is the
 * caller's job, not the sandbox's.
 */
export type SandboxSuccess = {
  readonly ok: true
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}

/**
 * The sandbox itself refused, killed, or could not start the execution.
 * `reason` is contractually safe to show a caller or an agent: no host paths,
 * no environment, no stack traces, no vendor internals.
 */
export type SandboxFailure = {
  readonly ok: false
  readonly failure: SandboxFailureKind
  readonly reason: string
  readonly durationMs: number
}

export type SandboxResult = SandboxSuccess | SandboxFailure

/** Files to materialise in a build's writable project directory, keyed by relative path. */
export type SandboxProjectFiles = Readonly<Record<string, string>>

/** What a caller asks {@link SandboxAdapter.openBuild} to stand up. */
export type OpenBuildInput = {
  /** The whole project tree written into the build's one writable directory. */
  readonly project: SandboxProjectFiles
  /** The declared policy for this build. The backend enforces or declares each property. */
  readonly limits: SandboxLimits
  /** Where a filesystem-backed backend may place its temp project. Ignored by remote backends. */
  readonly tempParentDir?: string
}

/**
 * One build environment: a versioned runtime plus the writable project, alive
 * across several worker executions and one artifact read. Always closed by the
 * caller in a `finally`.
 */
export interface SandboxBuild {
  /** Absolute path, inside this environment, that holds node_modules and the `lib/agent` workers. */
  readonly appRoot: string
  /** Absolute path, inside this environment, that holds `packages/learn-loop-core`. */
  readonly workspaceRoot: string
  /** The one writable directory: the draft project the workers build. */
  readonly projectDir: string
  /**
   * A version stamp for the runtime this build ran against, recorded with the
   * resulting artifact. The local monorepo has none; a remote backend reports
   * the manifest version of the fixed runtime it uploaded.
   */
  readonly runtimeVersion: string
  /** Runs one worker. Never throws vendor internals — always resolves to a result. */
  run(request: SandboxRequest): Promise<SandboxResult>
  /** Reads one file the build produced in `projectDir`, or `null` if it is absent. */
  readArtifact(relativePath: string): Promise<Buffer | null>
  /** Tears the environment down: removes the temp dir / stops the microVM. */
  close(): Promise<void>
}

export interface SandboxAdapter {
  readonly name: string
  /** True only for a backend that actually isolates (container/microVM). */
  readonly isolated: boolean
  /** Honest, per-backend statement of which policy properties it enforces. */
  readonly guarantees: Readonly<Record<SandboxGuarantee, boolean>>
  /** Opens one build environment. */
  openBuild(input: OpenBuildInput): Promise<SandboxBuild>
}

/**
 * Host environment variables allowed through to an execution. Deliberately
 * tiny, and deliberately free of anything that identifies or authenticates the
 * studio: no storage tokens, no database URLs, no model API keys. A real
 * backend supplies its own base image environment and should narrow this to
 * nothing.
 */
const HOST_ENVIRONMENT_ALLOWLIST = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
] as const

/** The declared policy for executing generated code. Callers pass this, not ad-hoc options. */
export const GENERATED_CODE_SANDBOX_LIMITS: SandboxLimits = {
  timeoutMs: 120_000,
  maxOutputBytes: 4 * 1024 * 1024,
  maxMemoryMb: 2048,
  maxProcesses: 64,
  maxCpuCores: 2,
  network: 'disabled',
  filesystem: { readOnly: true, writablePaths: [] },
  imports: 'declared-only',
  environmentAllowlist: HOST_ENVIRONMENT_ALLOWLIST,
}

/** Narrows the shared policy to one build's writable temp directory. */
export function sandboxLimitsForBuild(writableDir: string): SandboxLimits {
  return {
    ...GENERATED_CODE_SANDBOX_LIMITS,
    filesystem: { readOnly: true, writablePaths: [writableDir] },
  }
}

const FAILURE_SENTENCES: Record<SandboxFailureKind, string> = {
  timeout: 'The execution was stopped because it exceeded its execution time limit.',
  'memory-limit': 'The execution was stopped because it exceeded its memory limit.',
  'output-limit': 'The execution was stopped because it produced too much output.',
  'process-limit': 'The execution was stopped because it started too many processes.',
  'start-failed': 'The isolated execution environment could not be started.',
  crashed: 'The execution ended unexpectedly inside the sandbox.',
}

/**
 * The one approved way to turn a sandbox failure into text a caller may show.
 * Both halves are safe by construction: a fixed sentence per failure kind, plus
 * the adapter's own reason, which the interface requires to be internals-free.
 */
export function sandboxFailureSummary(failure: SandboxFailure) {
  return `${FAILURE_SENTENCES[failure.failure]} ${failure.reason}`.trim()
}

function sandboxEnvironment(limits: SandboxLimits) {
  const env: Record<string, string> = {}

  for (const key of limits.environmentAllowlist) {
    const value = process.env[key]
    if (typeof value === 'string') {
      env[key] = value
    }
  }

  // The app's own `ProcessEnv` type declares required keys; this is a fresh,
  // deliberately incomplete environment, which is the whole point.
  return env as NodeJS.ProcessEnv
}

/** The repository root that holds `packages/learn-loop-core`. Monorepo-only; the local backend. */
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

/** The `my-app` root that holds node_modules and the `lib/agent` workers. Monorepo-only. */
function findAppRoot(workspaceRoot: string) {
  const candidates = [process.cwd(), path.join(workspaceRoot, 'my-app')]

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

/** Writes a whole project file map into `dir`, creating parent directories as needed. */
async function materialiseProject(dir: string, project: SandboxProjectFiles) {
  await Promise.all(
    Object.entries(project).map(async ([relativePath, content]) => {
      const absolutePath = path.join(dir, relativePath)
      await mkdir(path.dirname(absolutePath), { recursive: true })
      await writeFile(absolutePath, content)
    }),
  )
}

/** The `guarantees` map of the local child process, stated honestly in one place. */
const LOCAL_GUARANTEES: Readonly<Record<SandboxGuarantee, boolean>> = {
  'no-secrets-in-environment': true,
  'time-limit': true,
  'output-size-cap': true,
  'temp-dir-cleanup': true,
  'read-only-filesystem': false,
  'network-disabled': false,
  'cpu-limit': false,
  'memory-limit': false,
  'process-limit': false,
  'restricted-imports': false,
  'descendant-teardown': false,
}

/** Runs one worker as a plain child process. Enforces only the time limit, output cap, and env allowlist. */
async function runLocalChildProcess(request: SandboxRequest): Promise<SandboxResult> {
  const { limits } = request
  const startedAt = Date.now()
  const durationMs = () => Date.now() - startedAt

  try {
    const execution = execFileAsync(
      process.execPath,
      [request.entry, JSON.stringify(request.payload ?? {})],
      {
        cwd: request.cwd,
        // Only the allowlist. Never `process.env`.
        env: sandboxEnvironment(limits),
        timeout: limits.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: limits.maxOutputBytes,
      },
    )

    // Always written and always closed, even when empty: a harness that reads
    // stdin to EOF before doing anything must not be able to hang.
    const childStdin = execution.child.stdin
    if (childStdin) {
      // A child that exits early makes this an EPIPE, which is its problem,
      // not a sandbox failure.
      childStdin.on('error', () => {})
      childStdin.end(request.stdin ?? '')
    }

    const { stdout, stderr } = await execution

    return {
      ok: true,
      exitCode: 0,
      stdout: String(stdout),
      stderr: String(stderr),
      durationMs: durationMs(),
    }
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & {
      stdout?: unknown
      stderr?: unknown
      code?: string | number
      killed?: boolean
      signal?: string
    }

    // Order matters: an over-budget execution is also killed, so the output cap
    // has to be recognised before the kill is.
    if (failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return {
        ok: false,
        failure: 'output-limit',
        reason: `The ${request.label} produced more than its ${limits.maxOutputBytes}-byte output limit and was stopped.`,
        durationMs: durationMs(),
      }
    }

    if (failed.killed === true || failed.signal === 'SIGKILL') {
      return {
        ok: false,
        failure: 'timeout',
        reason: `The ${request.label} ran longer than its ${limits.timeoutMs} ms execution time limit and was stopped.`,
        durationMs: durationMs(),
      }
    }

    if (typeof failed.code === 'number') {
      // A non-zero exit is the execution's own protocol result, not a sandbox
      // failure: the caller reads the streams and decides.
      return {
        ok: true,
        exitCode: failed.code,
        stdout: String(failed.stdout ?? ''),
        stderr: String(failed.stderr ?? ''),
        durationMs: durationMs(),
      }
    }

    // Everything else (spawn errors, missing entry) stays inside the sandbox:
    // the caller gets a kind, never the underlying error.
    return {
      ok: false,
      failure: 'start-failed',
      reason: `The ${request.label} could not be started.`,
      durationMs: durationMs(),
    }
  }
}

/**
 * The default local backend: a plain Node child process.
 *
 * **This is not isolation.** It enforces the time limit, the output-size cap
 * and the environment allowlist, and nothing else: the child shares the host
 * filesystem and network, and can spawn descendants that outlive it. It exists
 * because it is the seam a real backend slots into, and because local
 * development has no vendor credentials. Anything hosted and public must run an
 * `isolated: true` backend — see `generated-code-sandbox.md`.
 */
export function createLocalChildProcessSandbox(): SandboxAdapter {
  return {
    name: 'local-child-process',
    isolated: false,
    guarantees: LOCAL_GUARANTEES,
    async openBuild({ project, tempParentDir = os.tmpdir() }) {
      const workspaceRoot = findWorkspaceRoot()
      const appRoot = findAppRoot(workspaceRoot)
      const projectDir = await realpath(
        await mkdtemp(path.join(tempParentDir, 'learn-loop-build-')),
      )
      await materialiseProject(projectDir, project)

      return {
        appRoot,
        workspaceRoot,
        projectDir,
        // The monorepo is the runtime; there is no pinned version to record.
        runtimeVersion: 'local-monorepo',
        run: (request) => runLocalChildProcess(request),
        readArtifact: async (relativePath) => {
          try {
            return await readFile(path.join(projectDir, relativePath))
          } catch {
            return null
          }
        },
        close: () => rm(projectDir, { recursive: true, force: true }),
      }
    },
  }
}

/**
 * In-process fake for tests and local development. Because every execution is
 * declared as data, a fake can answer the same contract a microVM does: it
 * stands up a real temp `projectDir` so a stand-in worker can write its artifact
 * where the parent will read it, then routes every `run` to `respond`.
 */
export function createFakeSandbox(
  respond: (request: SandboxRequest) => SandboxResult | Promise<SandboxResult>,
  overrides: Partial<Pick<SandboxAdapter, 'name' | 'isolated' | 'guarantees'>> = {},
): SandboxAdapter {
  return {
    name: 'fake',
    isolated: false,
    guarantees: {
      'no-secrets-in-environment': true,
      'time-limit': false,
      'output-size-cap': false,
      'temp-dir-cleanup': false,
      'read-only-filesystem': false,
      'network-disabled': false,
      'cpu-limit': false,
      'memory-limit': false,
      'process-limit': false,
      'restricted-imports': false,
      'descendant-teardown': false,
    },
    ...overrides,
    async openBuild({ project, tempParentDir = os.tmpdir() }) {
      const projectDir = await realpath(
        await mkdtemp(path.join(tempParentDir, 'learn-loop-build-')),
      )
      await materialiseProject(projectDir, project)

      return {
        // A fake never runs a real worker, so the layout only has to make the
        // parent's entry paths well-formed; it points them at the project dir.
        appRoot: projectDir,
        workspaceRoot: projectDir,
        projectDir,
        runtimeVersion: 'fake',
        run: (request) => Promise.resolve(respond(request)),
        readArtifact: async (relativePath) => {
          try {
            return await readFile(path.join(projectDir, relativePath))
          } catch {
            return null
          }
        },
        close: () => rm(projectDir, { recursive: true, force: true }),
      }
    },
  }
}

/**
 * Chooses the backend for the resolved release mode. Production must isolate, so
 * it selects the Vercel Sandbox and never the local child process; every other
 * mode gets the local backend for development. The fail-closed executor guard
 * (`assertExecutorAllowed`) is the backstop that refuses a non-isolated backend
 * in production even if this selection were ever wrong.
 */
export function selectDefaultSandbox(mode: 'local' | 'preview' | 'production'): SandboxAdapter {
  return mode === 'production' ? createVercelSandbox() : createLocalChildProcessSandbox()
}

let defaultSandbox: SandboxAdapter | undefined

/**
 * The adapter used when a caller does not inject one. Resolved once from the
 * release configuration and memoized.
 */
export function resolveGeneratedCodeSandbox(): SandboxAdapter {
  defaultSandbox ??= selectDefaultSandbox(getReleaseConfiguration().mode)
  return defaultSandbox
}

/** Installs a different backend (a real isolation provider, or a fake). */
export function setGeneratedCodeSandbox(adapter: SandboxAdapter | undefined) {
  defaultSandbox = adapter
}
