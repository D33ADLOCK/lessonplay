import { describe, expect, it } from 'vitest'

import {
  consumeDailyGenerationStart,
  DAILY_GENERATION_LIMIT,
  type GenerationRateLimiter,
  type RateLimitResult,
} from '@/lib/agent/generation-limiter'

// The quota module is tested by injecting a fake limiter. We assert how it maps
// a rate-limit result into a decision — not any Upstash/Redis behaviour.

function limiterReturning(result: RateLimitResult): GenerationRateLimiter {
  return { limit: async () => result }
}

const throwingLimiter: GenerationRateLimiter = {
  limit: async () => {
    throw new Error('upstash unreachable')
  },
}

describe('consumeDailyGenerationStart', () => {
  it('caps the daily allowance at three starts', () => {
    expect(DAILY_GENERATION_LIMIT).toBe(3)
  })

  it('allows a start and reports remaining and reset when within the allowance', async () => {
    const resetAt = Date.now() + 60_000
    const decision = await consumeDailyGenerationStart(
      'user-1',
      limiterReturning({ success: true, remaining: 2, reset: resetAt }),
    )

    expect(decision).toEqual({ allowed: true, remaining: 2, resetAt })
  })

  it('reports exhausted with reset guidance once the allowance is spent', async () => {
    const resetAt = Date.now() + 60_000
    const decision = await consumeDailyGenerationStart(
      'user-1',
      limiterReturning({ success: false, remaining: 0, reset: resetAt }),
    )

    expect(decision).toEqual({
      allowed: false,
      reason: 'exhausted',
      remaining: 0,
      resetAt,
    })
  })

  it('fails closed as unavailable when the limiter throws', async () => {
    const decision = await consumeDailyGenerationStart('user-1', throwingLimiter)

    expect(decision).toEqual({ allowed: false, reason: 'unavailable' })
  })

  it('keys the allowance by the identifier it is given', async () => {
    const seen: string[] = []
    const recordingLimiter: GenerationRateLimiter = {
      limit: async (identifier) => {
        seen.push(identifier)
        return { success: true, remaining: 1, reset: Date.now() + 1_000 }
      },
    }

    await consumeDailyGenerationStart('clerk-user-abc', recordingLimiter)

    expect(seen).toEqual(['clerk-user-abc'])
  })
})
