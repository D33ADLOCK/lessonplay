import { describe, expect, it } from 'vitest'

import { selectDefaultSandbox } from '@/lib/agent/generated-code-sandbox'
import { createVercelSandbox } from '@/lib/agent/sandbox/vercel-sandbox'
import { createLocalChildProcessSandbox } from '@/lib/agent/generated-code-sandbox'
import {
  assertExecutorAllowed,
  resolveReleaseConfiguration,
  UnsafeExecutorError,
} from '@/lib/config/release-configuration'

const PRODUCTION_ENV: Record<string, string> = {
  RELEASE_MODE: 'production',
  POSTGRES_URL: 'postgres://prod',
  XAI_API_KEY: 'xai-prod',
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
}

describe('generated-code sandbox selection', () => {
  it('selects the isolated Vercel backend in production', () => {
    const adapter = selectDefaultSandbox('production')
    expect(adapter.name).toBe('vercel-sandbox')
    expect(adapter.isolated).toBe(true)
  })

  it('selects the local child process only for local development', () => {
    const local = selectDefaultSandbox('local')
    expect(local.name).toBe('local-child-process')
    expect(local.isolated).toBe(false)
  })

  it('selects the isolated Vercel backend in preview', () => {
    const preview = selectDefaultSandbox('preview')
    expect(preview.name).toBe('vercel-sandbox')
    expect(preview.isolated).toBe(true)
  })

  it('refuses the local child process in production, but allows the Vercel backend', () => {
    const production = resolveReleaseConfiguration(PRODUCTION_ENV)

    expect(() => assertExecutorAllowed(production, createLocalChildProcessSandbox())).toThrow(
      UnsafeExecutorError,
    )
    expect(() => assertExecutorAllowed(production, createVercelSandbox())).not.toThrow()
  })

  it('refuses the local child process in preview, but allows the Vercel backend', () => {
    const preview = resolveReleaseConfiguration({
      RELEASE_MODE: 'preview',
      POSTGRES_URL: 'postgres://preview',
      XAI_API_KEY: 'xai-preview',
      UPSTASH_REDIS_REST_URL: 'https://redis.example',
      UPSTASH_REDIS_REST_TOKEN: 'redis-preview',
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test',
      CLERK_SECRET_KEY: 'sk_test',
    })

    expect(() => assertExecutorAllowed(preview, createLocalChildProcessSandbox())).toThrow(
      UnsafeExecutorError,
    )
    expect(() => assertExecutorAllowed(preview, createVercelSandbox())).not.toThrow()
  })
})
