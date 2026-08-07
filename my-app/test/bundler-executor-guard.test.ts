import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resetReleaseConfigurationForTest, UnsafeExecutorError } from '@/lib/config/release-configuration'
import { bundleLearnLoopDraft } from '@/lib/agent/learn-loop-bundler'
import { createFakeSandbox, type SandboxResult } from '@/lib/agent/generated-code-sandbox'
import type { DraftRevision } from '@/lib/agent/draft-revision-store'

// The non-isolated backend a hosted production deployment must never run.
const nonIsolatedSandbox = createFakeSandbox(
  (): SandboxResult => ({ ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 0 }),
  { name: 'local-child-process', isolated: false },
)

// Enough of a revision to reach the guard; the guard runs before any file is
// written or any build starts, so the contents are never used.
const revision = { projectKind: 'experiment-lab', files: {} } as unknown as DraftRevision

const PRODUCTION_ENV: Record<string, string> = {
  RELEASE_MODE: 'production',
  POSTGRES_URL: 'postgres://prod',
  XAI_API_KEY: 'xai-prod',
  DAYTONA_API_KEY: 'daytona-prod',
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

describe('bundleLearnLoopDraft executor guard', () => {
  beforeEach(() => {
    resetReleaseConfigurationForTest()
    for (const [key, value] of Object.entries(PRODUCTION_ENV)) {
      process.env[key] = value
    }
  })

  afterEach(() => {
    for (const key of Object.keys(PRODUCTION_ENV)) {
      delete process.env[key]
    }
    resetReleaseConfigurationForTest()
  })

  it('refuses a non-isolated executor in production before running any build', async () => {
    await expect(
      bundleLearnLoopDraft({ revision, title: 'Test', sandbox: nonIsolatedSandbox }),
    ).rejects.toBeInstanceOf(UnsafeExecutorError)
  })
})
