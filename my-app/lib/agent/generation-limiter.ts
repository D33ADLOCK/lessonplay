/**
 * Daily generation quota — the one module that knows generation starts are
 * capped with Upstash Ratelimit. The route asks a single question ("may this
 * Clerk user start one more generation today?") and gets back a small decision.
 * It never sees Redis commands, key layout, or the fixed-window algorithm.
 *
 * Invariants:
 *   - The limit is keyed by the stable Clerk user ID, never by email or name.
 *   - Every started attempt counts. Automatic refunds are deferred (#109).
 *   - Fail closed: if Upstash is unreachable or misconfigured we return
 *     `unavailable` so the caller refuses the start, rather than letting
 *     unlimited Grok calls through.
 */

/** Each signed-in user may start at most this many generations per fixed day. */
export const DAILY_GENERATION_LIMIT = 3

/**
 * The single value the quota reads from a rate limiter. Structurally a subset
 * of what `@upstash/ratelimit` returns, so the real `Ratelimit` satisfies it
 * and a plain object satisfies it in tests.
 */
export interface RateLimitResult {
  /** True when this start was within the allowance. */
  readonly success: boolean
  /** Starts still available in the current window after this one. */
  readonly remaining: number
  /** Epoch milliseconds when the window resets and the allowance refills. */
  readonly reset: number
}

/** The one method the quota depends on. Lets tests inject a fake limiter. */
export interface GenerationRateLimiter {
  limit(identifier: string): Promise<RateLimitResult>
}

/** The outcome of trying to spend one daily generation start. */
export type GenerationQuotaDecision =
  | { readonly allowed: true; readonly remaining: number; readonly resetAt: number }
  | {
      readonly allowed: false
      readonly reason: 'exhausted'
      readonly remaining: number
      readonly resetAt: number
    }
  | { readonly allowed: false; readonly reason: 'unavailable' }

let defaultLimiter: GenerationRateLimiter | undefined

/**
 * Build (once) the real Upstash-backed limiter: a fixed window of
 * {@link DAILY_GENERATION_LIMIT} starts per identifier per day, keyed under a
 * stable prefix. The Upstash client is imported lazily so this module — and its
 * decision logic — can be unit tested with an injected limiter without the
 * Redis client or its environment being present.
 *
 * `Redis.fromEnv()` requires two environment variables in every hosted
 * deployment:
 *   - `UPSTASH_REDIS_REST_URL`
 *   - `UPSTASH_REDIS_REST_TOKEN`
 * If either is missing, limiter setup or the first Redis command fails and the
 * caller fails closed (see {@link consumeDailyGenerationStart}).
 */
async function getDefaultLimiter(): Promise<GenerationRateLimiter> {
  if (!defaultLimiter) {
    const { Ratelimit } = await import('@upstash/ratelimit')
    const { Redis } = await import('@upstash/redis')

    defaultLimiter = new Ratelimit({
      redis: Redis.fromEnv(),
      limiter: Ratelimit.fixedWindow(DAILY_GENERATION_LIMIT, '1 d'),
      prefix: 'lessonplay:generation:daily',
      analytics: false,
    })
  }

  return defaultLimiter
}

/**
 * Spend one daily generation start for a Clerk user. Call this immediately
 * before Grok, after authentication, the kill switch, and request validation
 * have all passed — so a disabled or invalid request never consumes a start.
 *
 * The `limiter` argument exists only for tests; production calls pass nothing
 * and use the shared Upstash limiter.
 */
export async function consumeDailyGenerationStart(
  clerkUserId: string,
  limiter?: GenerationRateLimiter,
): Promise<GenerationQuotaDecision> {
  let result: RateLimitResult
  try {
    const activeLimiter = limiter ?? (await getDefaultLimiter())
    result = await activeLimiter.limit(clerkUserId)
  } catch (error) {
    console.error('Generation quota check failed', error)
    return { allowed: false, reason: 'unavailable' }
  }

  if (result.success) {
    return { allowed: true, remaining: result.remaining, resetAt: result.reset }
  }

  return {
    allowed: false,
    reason: 'exhausted',
    remaining: result.remaining,
    resetAt: result.reset,
  }
}
