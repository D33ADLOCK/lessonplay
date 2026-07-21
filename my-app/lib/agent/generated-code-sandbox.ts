import 'server-only'

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * The one boundary generated code is allowed to execute behind.
 *
 * Building a generated game means *running* generated modules: the publish gate
 * SSR-loads the entry, and the bundler asks Vite to evaluate it. Both are
 * untrusted code paths. This module is the single seam they go through, so the
 * isolation mechanism can be swapped without touching gate or bundler logic.
 *
 * See `generated-code-sandbox.md` (next to this file) for the backend
 * candidates, what a real backend must satisfy, and the required security
 * review. Read `createLocalChildProcessSandbox` there too: the default local
 * backend is a plain child process and is NOT isolation.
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

/** One execution request. `payload` is the only caller data that crosses the boundary. */
export type SandboxRequest = {
  /** Human-readable name of the step, used verbatim in failure reasons. */
  readonly label: string
  /** Absolute path of the declared entry to execute. Never generated code itself. */
  readonly entry: string
  /** JSON-serialisable input. Nothing else — no env, no handles, no closures. */
  readonly payload: unknown
  /**
   * Input written to the execution's stdin and then closed.
   *
   * This is the *private* half of the request. `payload` lands in `argv`, which
   * generated code running inside the execution can read straight back out of
   * its own process — as it can `env`. stdin is the one channel a harness can
   * drain before evaluating anything untrusted, so it is where the publish
   * gate's per-run signing key travels. Never put a host secret here: it is only
   * private *from the generated code*, and only because the harness consumes it
   * first.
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

export interface SandboxAdapter {
  readonly name: string
  /** True only for a backend that actually isolates (container/microVM). */
  readonly isolated: boolean
  /** Honest, per-backend statement of which policy properties it enforces. */
  readonly guarantees: Readonly<Record<SandboxGuarantee, boolean>>
  /** Runs one execution. Never throws vendor internals — always resolves to a result. */
  run(request: SandboxRequest): Promise<SandboxResult>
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
    guarantees: {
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
    },
    async run(request) {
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

        // Always written and always closed, even when empty: a harness that
        // reads stdin to EOF before doing anything must not be able to hang.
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

        // Order matters: an over-budget execution is also killed, so the
        // output cap has to be recognised before the kill is.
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
          // A non-zero exit is the execution's own protocol result, not a
          // sandbox failure: the caller reads the streams and decides.
          return {
            ok: true,
            exitCode: failed.code,
            stdout: String(failed.stdout ?? ''),
            stderr: String(failed.stderr ?? ''),
            durationMs: durationMs(),
          }
        }

        // Everything else (spawn errors, missing entry) stays inside the
        // sandbox: the caller gets a kind, never the underlying error.
        return {
          ok: false,
          failure: 'start-failed',
          reason: `The ${request.label} could not be started.`,
          durationMs: durationMs(),
        }
      }
    },
  }
}

/**
 * In-process fake for tests and local development. Because every execution is
 * declared as data, a fake can answer the same contract a microVM does.
 */
export function createFakeSandbox(
  respond: (request: SandboxRequest) => SandboxResult | Promise<SandboxResult>,
  overrides: Partial<Omit<SandboxAdapter, 'run'>> = {},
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
    run: (request) => Promise.resolve(respond(request)),
  }
}

let defaultSandbox: SandboxAdapter | undefined

/**
 * The adapter used when a caller does not inject one. Swapping the studio to a
 * real isolation backend is a change here and nowhere else.
 */
export function resolveGeneratedCodeSandbox(): SandboxAdapter {
  defaultSandbox ??= createLocalChildProcessSandbox()
  return defaultSandbox
}

/** Installs a different backend (a real isolation provider, or a fake). */
export function setGeneratedCodeSandbox(adapter: SandboxAdapter | undefined) {
  defaultSandbox = adapter
}
