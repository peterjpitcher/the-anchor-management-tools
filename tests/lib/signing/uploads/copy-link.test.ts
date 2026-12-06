// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))

import { buildCopyLinkUrl, signCopyLink, verifyCopyLink } from '@/lib/signing/uploads/copy-link'
import { COPY_LINK_DAYS } from '@/lib/signing/uploads/limits'

const PARTY = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-12-04T10:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

let originalSecret: string | undefined
beforeEach(() => {
  originalSecret = process.env.CRON_SECRET
  process.env.CRON_SECRET = 'a-long-test-secret-for-the-copy-link'
})
afterEach(() => {
  if (originalSecret === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = originalSecret
})

describe('copy link', () => {
  it('a fresh link names its person and runs for 30 days', () => {
    const verified = verifyCopyLink(signCopyLink(PARTY, NOW), NOW)
    expect(verified?.partyId).toBe(PARTY)
    expect(verified?.expiresAt.getTime()).toBe(NOW.getTime() + COPY_LINK_DAYS * DAY)
  })

  it('still works just before it ends and not at the end', () => {
    const token = signCopyLink(PARTY, NOW)
    expect(verifyCopyLink(token, new Date(NOW.getTime() + COPY_LINK_DAYS * DAY - 2000))).not.toBeNull()
    expect(verifyCopyLink(token, new Date(NOW.getTime() + COPY_LINK_DAYS * DAY))).toBeNull()
    expect(verifyCopyLink(token, new Date(NOW.getTime() + 31 * DAY))).toBeNull()
  })

  it('a tampered link is refused: person, expiry or signature changed', () => {
    const [id, expiry, signature] = signCopyLink(PARTY, NOW).split('.')
    expect(verifyCopyLink(`${OTHER}.${expiry}.${signature}`, NOW)).toBeNull()
    expect(verifyCopyLink(`${id}.${Number(expiry) + 86400}.${signature}`, NOW)).toBeNull()
    const flipped = signature.slice(0, -1) + (signature.endsWith('A') ? 'B' : 'A')
    expect(verifyCopyLink(`${id}.${expiry}.${flipped}`, NOW)).toBeNull()
    expect(verifyCopyLink(`${id}.${expiry}.`, NOW)).toBeNull()
  })

  it('a link made for one person names that person and no other', () => {
    expect(verifyCopyLink(signCopyLink(PARTY, NOW), NOW)?.partyId).toBe(PARTY)
    expect(verifyCopyLink(signCopyLink(OTHER, NOW), NOW)?.partyId).toBe(OTHER)
  })

  it('refuses nonsense without throwing', () => {
    for (const bad of ['', 'abc', 'a.b.c', `${PARTY}.1.2.3`, `${PARTY}.-5.${'A'.repeat(43)}`, 'x'.repeat(500), '../../etc/passwd']) {
      expect(verifyCopyLink(bad, NOW)).toBeNull()
    }
  })

  it('a link made under another secret is refused (rotating CRON_SECRET ends every link)', () => {
    const token = signCopyLink(PARTY, NOW)
    process.env.CRON_SECRET = 'a-different-secret-entirely-here'
    expect(verifyCopyLink(token, NOW)).toBeNull()
  })

  it('fails closed with no secret: nothing is made or checked', () => {
    const token = signCopyLink(PARTY, NOW)
    delete process.env.CRON_SECRET
    expect(() => signCopyLink(PARTY, NOW)).toThrow(/CRON_SECRET/)
    expect(() => verifyCopyLink(token, NOW)).toThrow(/CRON_SECRET/)
  })

  it('will not make a link for something that is not a person id', () => {
    expect(() => signCopyLink('not-a-uuid', NOW)).toThrow()
  })

  it('the address is on the app, under the copy route', () => {
    expect(buildCopyLinkUrl('tok')).toBe('https://management.example.test/api/signing/copy/tok')
  })
})
