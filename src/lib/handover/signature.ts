/**
 * The shared-secret signature on calls from the new app to this one (SW-18, SW-19, SW-23).
 *
 * `x-handover-signature` is the hex HMAC-SHA256 of
 * `<x-handover-timestamp>.<METHOD>.<path and query>.` followed by the raw body bytes.
 */
import { createHmac, timingSafeEqual } from 'crypto'

export const SIGNATURE_HEADER = 'x-handover-signature'
export const TIMESTAMP_HEADER = 'x-handover-timestamp'
export const MAX_AGE_SECONDS = 300
const MIN_SECRET_LENGTH = 32

export function handoverSignature(
  secret: string,
  timestamp: string,
  method: string,
  pathAndQuery: string,
  body: Buffer | string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${method.toUpperCase()}.${pathAndQuery}.`)
    .update(body)
    .digest('hex')
}

/** False for a missing or short secret, a stale timestamp or any mismatch. */
export function isSignedByNewApp(request: Request, body: Buffer | string, now: Date = new Date()): boolean {
  const secret = process.env.HANDOVER_SHARED_SECRET?.trim()
  const timestamp = request.headers.get(TIMESTAMP_HEADER)?.trim() ?? ''
  const given = request.headers.get(SIGNATURE_HEADER)?.trim() ?? ''
  if (!secret || secret.length < MIN_SECRET_LENGTH || !/^\d{1,12}$/.test(timestamp)) return false
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false

  const url = new URL(request.url)
  const expected = handoverSignature(secret, timestamp, request.method, `${url.pathname}${url.search}`, body)
  const left = Buffer.from(given)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}
