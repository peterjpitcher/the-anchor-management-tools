import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { logger } from '@/lib/logger'

/**
 * The shared Upstash sliding-window limiters, one per prefix, window and limit. Used by the IP
 * limiter in distributed-rate-limit.ts and by the API key guard (src/lib/api/auth.ts).
 */
export type UpstashLimiterOptions = {
  prefix: string
  window: `${number} s` | `${number} m` | `${number} h` | `${number} d`
  max: number
}

const limiterCache = new Map<string, Ratelimit>()

export function getUpstashLimiter(options: UpstashLimiterOptions): Ratelimit | null {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN

  if (!url || !token) {
    return null
  }

  const cacheKey = `${options.prefix}:${options.window}:${options.max}`
  const existing = limiterCache.get(cacheKey)
  if (existing) {
    return existing
  }

  const limiter = new Ratelimit({
    redis: new Redis({ url, token }),
    limiter: Ratelimit.slidingWindow(options.max, options.window),
    analytics: true,
    prefix: options.prefix,
  })
  limiterCache.set(cacheKey, limiter)
  return limiter
}

/**
 * Count one request for a subject that is not a web request's IP (an API key, say) in the shared
 * Upstash store only.
 *
 * Answers `null` when Upstash is not configured or the call fails, rather than falling back to a
 * per-copy count, so a caller with a stronger fallback of its own (the API key guard counts its
 * usage log) can use that instead. A refused request is not counted.
 */
export async function checkSharedRateLimit(
  options: UpstashLimiterOptions & { identifier: string }
): Promise<{ limited: boolean } | null> {
  const limiter = getUpstashLimiter(options)
  if (!limiter) return null

  try {
    const result = await limiter.limit(options.identifier)
    return { limited: !result.success }
  } catch (error) {
    logger.error('Shared rate limit check failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { prefix: options.prefix },
    })
    return null
  }
}
