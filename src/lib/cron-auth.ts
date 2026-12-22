import type { NextRequest } from 'next/server'
import { createHash, timingSafeEqual } from 'crypto'

type CronRequest = Request | NextRequest

export type CronAuthResult = {
  authorized: boolean
  reason?: string
}

function secureEquals(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left).digest()
  const rightDigest = createHash('sha256').update(right).digest()
  return timingSafeEqual(leftDigest, rightDigest)
}

function headerEquals(header: string | null, value: string | undefined) {
  if (!header || !value) return false
  return secureEquals(header.trim(), value)
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** True when the request was addressed to this machine (localhost, 127.0.0.1 or ::1). */
function isLocalRequest(request: CronRequest): boolean {
  let hostname: string
  try {
    hostname = new URL(request.url).hostname.toLowerCase()
  } catch {
    return false
  }
  if (!LOCAL_HOSTNAMES.has(hostname)) return false

  // A proxy in front (a tunnel, a shared dev box) forwards outside traffic to localhost and says
  // so in these headers; such a request did not come from this machine.
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim().toLowerCase()
  if (forwardedHost) {
    const forwardedHostname = forwardedHost.replace(/:\d+$/, '')
    if (!LOCAL_HOSTNAMES.has(forwardedHostname)) return false
  }
  return true
}

export function authorizeCronRequest(request: CronRequest): CronAuthResult {
  const cronSecret = process.env.CRON_SECRET?.trim()
  const authHeader = request.headers.get('authorization')?.trim() ?? null
  const vercelCronHeader = request.headers.get('x-vercel-cron')
  const isVercelCronHeaderPresent = vercelCronHeader === '1'

  if (!cronSecret) {
    if (process.env.NODE_ENV === 'production') {
      return {
        authorized: false,
        reason: 'CRON_SECRET is required in production'
      }
    }

    // Outside production a missing secret used to let any request run a cron, so a dev or test
    // server reachable from elsewhere would run jobs (and send messages) for anyone. Without a
    // secret, only a request to this machine itself (npm run dev on localhost) may run one.
    if (isLocalRequest(request)) {
      return { authorized: true }
    }

    return {
      authorized: false,
      reason: 'CRON_SECRET is not set, so only requests to localhost may run a cron'
    }
  }

  const bearerSecret = `Bearer ${cronSecret}`
  if (headerEquals(authHeader, bearerSecret) || headerEquals(authHeader, cronSecret)) {
    return { authorized: true }
  }

  // Keep this signal for diagnostics only; it is not trusted for auth by itself.
  if (isVercelCronHeaderPresent) {
    return {
      authorized: false,
      reason: 'Vercel cron header present but authorization secret is invalid or missing'
    }
  }

  return {
    authorized: false,
    reason: 'Missing or invalid cron credentials'
  }
}
