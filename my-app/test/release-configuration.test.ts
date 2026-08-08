import { describe, expect, it } from 'vitest'

import {
  assertExecutorAllowed,
  assertGenerationEnabled,
  GenerationDisabledError,
  ReleaseConfigurationError,
  resolveReleaseConfiguration,
  UnsafeExecutorError,
} from '@/lib/config/release-configuration'

/** A fully-populated production environment, so individual tests can omit one
 * key at a time and assert what is reported missing. */
function productionEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    VERCEL_ENV: 'production',
    POSTGRES_URL: 'postgres://prod',
    XAI_API_KEY: 'xai-prod',
    DAYTONA_API_KEY: 'daytona-prod',
    DAYTONA_NETWORK_ALLOW_LIST: '203.0.113.0/24',
    UPSTASH_REDIS_REST_URL: 'https://redis.example',
    UPSTASH_REDIS_REST_TOKEN: 'redis-prod',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live',
    CLERK_SECRET_KEY: 'sk_live',
    R2_S3_ENDPOINT: 'https://r2',
    R2_ACCESS_KEY_ID: 'r2-key',
    R2_SECRET_ACCESS_KEY: 'r2-secret',
    R2_BUCKET_NAME: 'games',
    R2_PUBLIC_BASE_URL: 'https://games.example',
    NEXT_PUBLIC_APP_URL: 'https://app.example',
    ...overrides,
  }
}

const isolatedExecutor = { name: 'mastra-daytona', isolated: true }
const localExecutor = { name: 'local-child-process', isolated: false }

describe('runtime mode resolution', () => {
  it('is local when nothing marks a hosted deployment', () => {
    expect(resolveReleaseConfiguration({}).mode).toBe('local')
  })

  it('maps VERCEL_ENV to preview and production', () => {
    expect(resolveReleaseConfiguration({ VERCEL_ENV: 'preview', ...hostedSecrets() }).mode).toBe(
      'preview',
    )
    expect(resolveReleaseConfiguration(productionEnv()).mode).toBe('production')
  })

  it('does not let RELEASE_MODE lower Vercel\'s security mode', () => {
    expect(resolveReleaseConfiguration({
      ...productionEnv(),
      RELEASE_MODE: 'local',
      VERCEL_ENV: 'production',
    }).mode).toBe('production')
    expect(resolveReleaseConfiguration({
      RELEASE_MODE: 'local',
      VERCEL_ENV: 'preview',
      ...hostedSecrets(),
    }).mode).toBe('preview')
  })
})

describe('mode capabilities', () => {
  it('requires an isolated executor in hosted modes', () => {
    expect(resolveReleaseConfiguration({}).requiresIsolatedExecutor).toBe(false)
    expect(
      resolveReleaseConfiguration({ VERCEL_ENV: 'preview', ...hostedSecrets() })
        .requiresIsolatedExecutor,
    ).toBe(true)
    expect(resolveReleaseConfiguration(productionEnv()).requiresIsolatedExecutor).toBe(true)
  })
})

describe('required configuration (fail closed)', () => {
  it('resolves a fully-configured production environment', () => {
    expect(() => resolveReleaseConfiguration(productionEnv())).not.toThrow()
  })

  it('names every missing production value instead of returning a half config', () => {
    let caught: unknown
    try {
      resolveReleaseConfiguration(
        productionEnv({
          XAI_API_KEY: undefined,
          DAYTONA_NETWORK_ALLOW_LIST: '   ',
          R2_BUCKET_NAME: '   ',
        }),
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ReleaseConfigurationError)
    const failure = caught as ReleaseConfigurationError
    expect(failure.missing).toContain('XAI_API_KEY')
    expect(failure.missing).toContain('DAYTONA_NETWORK_ALLOW_LIST')
    expect(failure.missing).toContain('R2_BUCKET_NAME')
    // A named failure must not leak a secret value.
    expect(failure.message).not.toContain('xai-prod')
  })

  it('does not require secrets in local development', () => {
    expect(() => resolveReleaseConfiguration({})).not.toThrow()
  })

  it('rejects malformed hosted network allow lists', () => {
    for (const value of ['not-a-cidr', '192.0.2.1/', '192.0.2.1/0x10']) {
      expect(() => resolveReleaseConfiguration(productionEnv({
        DAYTONA_NETWORK_ALLOW_LIST: value,
      }))).toThrowError(ReleaseConfigurationError)
    }
  })
})

describe('executor guard', () => {
  it('rejects the local child-process executor in production', () => {
    const config = resolveReleaseConfiguration(productionEnv())
    expect(() => assertExecutorAllowed(config, localExecutor)).toThrow(UnsafeExecutorError)
  })

  it('rejects the local child-process executor in preview', () => {
    const config = resolveReleaseConfiguration({ VERCEL_ENV: 'preview', ...hostedSecrets() })
    expect(() => assertExecutorAllowed(config, localExecutor)).toThrow(UnsafeExecutorError)
  })

  it('allows an isolated executor in production', () => {
    const config = resolveReleaseConfiguration(productionEnv())
    expect(() => assertExecutorAllowed(config, isolatedExecutor)).not.toThrow()
  })

  it('allows the local executor in local development', () => {
    const config = resolveReleaseConfiguration({})
    expect(() => assertExecutorAllowed(config, localExecutor)).not.toThrow()
  })
})

describe('generation kill switch', () => {
  it('is enabled by default', () => {
    expect(resolveReleaseConfiguration({}).generationEnabled).toBe(true)
  })

  it('is disabled when GENERATION_ENABLED is turned off', () => {
    for (const value of ['false', '0', 'off', 'OFF']) {
      expect(resolveReleaseConfiguration({ GENERATION_ENABLED: value }).generationEnabled).toBe(
        false,
      )
    }
  })

  it('assertGenerationEnabled throws only when generation is off', () => {
    const on = resolveReleaseConfiguration({})
    const off = resolveReleaseConfiguration({ GENERATION_ENABLED: 'false' })
    expect(() => assertGenerationEnabled(on)).not.toThrow()
    expect(() => assertGenerationEnabled(off)).toThrow(GenerationDisabledError)
  })

  it('still resolves a valid config while generation is disabled (reads stay available)', () => {
    // Turning generation off must not invalidate configuration: read paths that
    // resolve config to serve published games keep working.
    const config = resolveReleaseConfiguration(productionEnv({ GENERATION_ENABLED: 'false' }))
    expect(config.mode).toBe('production')
    expect(config.generationEnabled).toBe(false)
  })
})

/** The hosted-but-not-production secrets a preview deployment requires. */
function hostedSecrets() {
  return {
    POSTGRES_URL: 'postgres://dev',
    XAI_API_KEY: 'xai-dev',
    DAYTONA_API_KEY: 'daytona-dev',
    DAYTONA_NETWORK_ALLOW_LIST: '203.0.113.0/24',
    UPSTASH_REDIS_REST_URL: 'https://redis.example',
    UPSTASH_REDIS_REST_TOKEN: 'redis-dev',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test',
    CLERK_SECRET_KEY: 'sk_test',
    R2_S3_ENDPOINT: 'https://r2-dev',
    R2_ACCESS_KEY_ID: 'r2-dev-key',
    R2_SECRET_ACCESS_KEY: 'r2-dev-secret',
    R2_BUCKET_NAME: 'games-dev',
    R2_PUBLIC_BASE_URL: 'https://games-dev.example',
  }
}
