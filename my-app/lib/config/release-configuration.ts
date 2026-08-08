import { isIP } from 'node:net'

/**
 * Release Configuration — the single boundary that answers four release-time
 * questions for the whole application, so that no other module reads the raw
 * environment or re-decides what is safe in which deployment:
 *
 *   1. Which runtime mode is active — `local`, `preview`, or `production`?
 *   2. Is generation enabled, or has the emergency kill switch stopped new work?
 *   3. Are all required secrets and service endpoints present for this mode?
 *   4. Is a given generated-code executor allowed to run in this mode?
 *
 * Callers consume a validated {@link ReleaseConfiguration} value. They never
 * read `process.env` for these concerns and never re-derive the rules below.
 *
 * Invariants this module upholds:
 *   - Production refuses to resolve at all if a required secret is missing
 *     (fail closed: no half-configured production).
 *   - Production refuses any executor that is not isolated, so generated code
 *     can never run in the local child-process path on a public deployment.
 *   - The kill switch only gates *generation*. It never touches configuration
 *     resolution for read paths, so published games stay playable while it is
 *     off.
 */

/** The three deployment shapes the product runs in. */
export type RuntimeMode = 'local' | 'preview' | 'production'

/**
 * A validated snapshot of the release environment. Produced only by
 * {@link resolveReleaseConfiguration}; never constructed by hand.
 */
export interface ReleaseConfiguration {
  /** Which deployment shape this process is running as. */
  readonly mode: RuntimeMode
  /** False when the kill switch has stopped new generation. */
  readonly generationEnabled: boolean
  /**
   * True when a generated-code executor must be isolated to be allowed here.
   * Hosted modes (preview and production) require isolation; only local
   * development may use the non-isolated child-process executor.
   */
  readonly requiresIsolatedExecutor: boolean
}

/** The minimal shape a generated-code executor exposes to the release guard. */
export interface ExecutorDescriptor {
  readonly name: string
  /** True only for a backend that actually isolates (container / microVM). */
  readonly isolated: boolean
}

/**
 * Thrown when required configuration is absent or invalid for the resolved
 * mode. Carries the *names* of those values (never their secret values) so a
 * deployment failure is legible without leaking anything.
 */
export class ReleaseConfigurationError extends Error {
  readonly mode: RuntimeMode
  readonly missing: readonly string[]

  constructor(mode: RuntimeMode, missing: readonly string[]) {
    super(
      `Release configuration for "${mode}" is incomplete. Missing or invalid values: ${missing.join(
        ', ',
      )}.`,
    )
    this.name = 'ReleaseConfigurationError'
    this.mode = mode
    this.missing = missing
  }
}

/** Thrown when generation is attempted while the kill switch is off. */
export class GenerationDisabledError extends Error {
  constructor() {
    super('Generation is currently disabled by the kill switch.')
    this.name = 'GenerationDisabledError'
  }
}

/** Thrown when an executor is not permitted to run generated code in this mode. */
export class UnsafeExecutorError extends Error {
  readonly mode: RuntimeMode
  readonly executorName: string

  constructor(mode: RuntimeMode, executorName: string) {
    super(
      `Executor "${executorName}" is not isolated and cannot run generated code in "${mode}".`,
    )
    this.name = 'UnsafeExecutorError'
    this.mode = mode
    this.executorName = executorName
  }
}

/**
 * The base set of secrets any hosted deployment needs to serve authenticated
 * generation. Local development is allowed to run without them (a developer may
 * have only a subset wired up), so they are enforced for `preview` and
 * `production` only.
 */
const HOSTED_REQUIRED_KEYS = [
  'POSTGRES_URL',
  'XAI_API_KEY',
  'DAYTONA_API_KEY',
  'DAYTONA_NETWORK_ALLOW_LIST',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY',
  'CLERK_SECRET_KEY',
  'R2_S3_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
  'R2_PUBLIC_BASE_URL',
] as const

/**
 * Additional configuration a public production deployment needs. R2 settings
 * are already hosted requirements; production adds only the public app URL.
 */
const PRODUCTION_REQUIRED_KEYS = [
  ...HOSTED_REQUIRED_KEYS,
  'NEXT_PUBLIC_APP_URL',
] as const

/** The env-var names required for a given mode. Preview mirrors hosted needs. */
function requiredKeysFor(mode: RuntimeMode): readonly string[] {
  switch (mode) {
    case 'production':
      return PRODUCTION_REQUIRED_KEYS
    case 'preview':
      return HOSTED_REQUIRED_KEYS
    case 'local':
      return []
  }
}

type Env = Record<string, string | undefined>

/**
 * Resolve the deployment shape.
 *
 * Vercel's environment is the security floor. `RELEASE_MODE` may raise that
 * floor (for example preview to production), but can never turn a hosted
 * deployment into local mode.
 */
function resolveRuntimeMode(env: Env): RuntimeMode {
  const override = env.RELEASE_MODE?.trim().toLowerCase()
  const vercelEnv = env.VERCEL_ENV?.trim().toLowerCase()
  if (vercelEnv === 'production') return 'production'
  if (vercelEnv === 'preview') {
    return override === 'production' ? 'production' : 'preview'
  }
  if (override === 'local' || override === 'preview' || override === 'production') {
    return override
  }
  return 'local'
}

/** Kill switch: generation is on unless explicitly turned off. */
function resolveGenerationEnabled(env: Env): boolean {
  const raw = env.GENERATION_ENABLED?.trim().toLowerCase()
  return raw !== 'false' && raw !== '0' && raw !== 'off'
}

/** A value counts as present only when it is a non-empty, non-blank string. */
function isPresent(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function isValidCidrList(value: string | undefined) {
  if (!isPresent(value)) return false
  return value!.split(',').every((entry) => {
    const parts = entry.trim().split('/')
    if (parts.length !== 2) return false
    const [address, prefix] = parts
    const version = isIP(address)
    if (!/^\d+$/.test(prefix)) return false
    const bits = Number(prefix)
    return version !== 0 && Number.isInteger(bits) && bits >= 0 &&
      bits <= (version === 4 ? 32 : 128)
  })
}

/**
 * Validate the environment and produce a {@link ReleaseConfiguration}.
 *
 * Fails closed: if the resolved mode requires secrets that are missing, this
 * throws {@link ReleaseConfigurationError} naming exactly what is absent rather
 * than returning a half-valid config.
 *
 * Pure over its `env` argument, so it can be exercised with fabricated
 * environments in tests without touching the real process.
 */
export function resolveReleaseConfiguration(
  env: Env = process.env,
): ReleaseConfiguration {
  const mode = resolveRuntimeMode(env)

  const missing = requiredKeysFor(mode).filter((key) =>
    key === 'DAYTONA_NETWORK_ALLOW_LIST'
      ? !isValidCidrList(env[key])
      : !isPresent(env[key]),
  )
  if (missing.length > 0) {
    throw new ReleaseConfigurationError(mode, missing)
  }

  return {
    mode,
    generationEnabled: resolveGenerationEnabled(env),
    requiresIsolatedExecutor: mode === 'preview' || mode === 'production',
  }
}

let cached: ReleaseConfiguration | undefined

/**
 * The process-wide validated configuration, resolved once at the first request
 * boundary that needs it and memoized thereafter. Application code should use
 * this; {@link resolveReleaseConfiguration} exists for pure testing.
 */
export function getReleaseConfiguration(): ReleaseConfiguration {
  cached ??= resolveReleaseConfiguration()
  return cached
}

/** Clears the memoized configuration. Test-only. */
export function resetReleaseConfigurationForTest(): void {
  cached = undefined
}

/**
 * Kill-switch guard for the point just before the model runs. Throws
 * {@link GenerationDisabledError} when generation is off. Admission code that
 * wants to answer with an HTTP status can read `config.generationEnabled`
 * directly instead of catching.
 */
export function assertGenerationEnabled(config: ReleaseConfiguration): void {
  if (!config.generationEnabled) {
    throw new GenerationDisabledError()
  }
}

/**
 * Fail-closed executor guard. In a mode that requires isolation, a
 * non-isolated executor (the local child process) is refused before any
 * generated code can run. In local development, any executor is allowed.
 */
export function assertExecutorAllowed(
  config: ReleaseConfiguration,
  executor: ExecutorDescriptor,
): void {
  if (config.requiresIsolatedExecutor && !executor.isolated) {
    throw new UnsafeExecutorError(config.mode, executor.name)
  }
}
