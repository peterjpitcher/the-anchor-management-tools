import { createHmac, timingSafeEqual } from 'node:crypto'
import { getAppUrl } from '@/lib/env'
import { COPY_LINK_DAYS } from './limits'

/**
 * The secure download link for a finished PDF too large to attach (plan A.7).
 *
 * A signer's own link is spent on signing, so it cannot serve the finished copy. This one is
 * stateless: `{partyId}.{expiryEpochSeconds}.{hmac}`, with the key derived from the mandatory
 * `CRON_SECRET`, so nothing is stored and there is no column to leak. It names a person, never a
 * file: the route looks up that person's document, checks they signed and it is finished, and
 * streams the PDF. Rotating `CRON_SECRET` ends every link, as it does for the other derived
 * token secrets.
 */

const KEY_PURPOSE = 'signing-copy-link-v1'
const PARTY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/
const DAY_SECONDS = 24 * 60 * 60

function derivedKey(): Buffer {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) throw new Error('CRON_SECRET is not set, so a copy link cannot be made or checked.')
  return createHmac('sha256', secret).update(KEY_PURPOSE).digest()
}

function sign(partyId: string, expiry: number): string {
  return createHmac('sha256', derivedKey()).update(`${partyId}.${expiry}`).digest('base64url')
}

/** A new link token for one person's copy. Throws when `CRON_SECRET` is missing: no weak fallback. */
export function signCopyLink(partyId: string, now: Date = new Date()): string {
  if (!PARTY_ID.test(partyId)) throw new Error('A copy link needs a valid person id.')
  const expiry = Math.floor(now.getTime() / 1000) + COPY_LINK_DAYS * DAY_SECONDS
  return `${partyId}.${expiry}.${sign(partyId, expiry)}`
}

/** The full address a person opens, for the email. */
export function buildCopyLinkUrl(token: string): string {
  return `${getAppUrl()}/api/signing/copy/${token}`
}

/**
 * Who the token is for and when it ends, or null for anything that is not a live token we issued:
 * malformed, tampered, expired, or made under another secret. One answer for all of them, so the
 * caller cannot tell the person which. A missing `CRON_SECRET` is our fault and throws.
 */
export function verifyCopyLink(token: string, now: Date = new Date()): { partyId: string; expiresAt: Date } | null {
  if (typeof token !== 'string' || token.length > 200) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [partyId, expiryText, signature] = parts
  if (!PARTY_ID.test(partyId) || !/^\d{1,12}$/.test(expiryText) || !SIGNATURE.test(signature)) return null

  const expected = Buffer.from(sign(partyId, Number(expiryText)))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null

  const expiry = Number(expiryText)
  if (expiry * 1000 <= now.getTime()) return null
  return { partyId, expiresAt: new Date(expiry * 1000) }
}
