import { createHmac, timingSafeEqual } from 'crypto'

// CALENDAR_TOKEN_SECRET is not yet documented as set in production (docs/agent-reference.md lists
// the service-role fallback), so the fallback stays: removing it would break every live calendar
// link. Set CALENDAR_TOKEN_SECRET and reset links to move off the service-role key.
function getTokenSecret(): string {
  const secret = process.env.CALENDAR_TOKEN_SECRET ?? process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new Error('CALENDAR_TOKEN_SECRET or SUPABASE_SERVICE_ROLE_KEY must be set')
  return secret
}

/** A version below 1 (or missing) is the original link: the token is exactly the pre-version HMAC. */
function withVersion(subject: string, version: number | null | undefined): string {
  const v = Number.isInteger(version) && (version as number) > 0 ? (version as number) : 0
  return v === 0 ? subject : `${subject}:v${v}`
}

function safeEqual(expected: string, token: string): boolean {
  if (expected.length !== token.length) return false
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(token))
  } catch {
    return false
  }
}

/**
 * The staff portal calendar feed token. `version` is employees.calendar_token_version; bumping it
 * resets the link. Version 0 gives the same token as before versions existed.
 */
export function generateCalendarToken(employeeId: string, version: number | null = 0): string {
  return createHmac('sha256', getTokenSecret())
    .update(withVersion(employeeId, version))
    .digest('hex')
    .slice(0, 32)
}

export function verifyCalendarToken(employeeId: string, token: string, version: number | null = 0): boolean {
  return safeEqual(generateCalendarToken(employeeId, version), token)
}

/**
 * Generate a per-user rota feed token.
 * Uses a 'rota-feed:' prefix to avoid collisions with employee calendar tokens. `version` is
 * profiles.rota_feed_token_version; version 0 gives the original token.
 */
export function generateRotaFeedToken(userId: string, version: number | null = 0): string {
  return createHmac('sha256', getTokenSecret())
    .update(withVersion(`rota-feed:${userId}`, version))
    .digest('hex')
    .slice(0, 32)
}

/** Verify a rota feed token for the given user and link version. */
export function verifyRotaFeedToken(userId: string, token: string, version: number | null = 0): boolean {
  return safeEqual(generateRotaFeedToken(userId, version), token)
}
