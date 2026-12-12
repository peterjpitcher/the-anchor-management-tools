// @vitest-environment node
// Sending to the manager mailbox: once per key, the claim given back when the email did not go,
// the kill switches never bypassed, a malformed notice refused, and never a throw.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  claim: vi.fn(),
  persist: vi.fn(),
  release: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: mocks.sendEmail }))
vi.mock('@/lib/api/idempotency', () => ({
  claimIdempotencyKey: mocks.claim,
  persistIdempotencyResponse: mocks.persist,
  releaseIdempotencyClaim: mocks.release,
  computeIdempotencyRequestHash: () => 'hash',
}))

import { sendManagerNotice, STAFF_NOTICE_RECIPIENT } from '@/lib/signing/staff-notices'

const EMAIL = { subject: 'Documents not sent: Sam Example', text: 'Hello', html: '<p>Hello</p>' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendEmail.mockResolvedValue({ success: true })
  mocks.claim.mockResolvedValue({ state: 'claimed' })
  mocks.persist.mockResolvedValue(undefined)
  mocks.release.mockResolvedValue(undefined)
})

describe('sendManagerNotice', () => {
  it('goes to the one manager mailbox constant', async () => {
    const outcome = await sendManagerNotice({ email: EMAIL, onceKey: 'k' })
    expect(STAFF_NOTICE_RECIPIENT).toBe('manager@the-anchor.pub')
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'manager@the-anchor.pub', commType: 'signing_staff_notice' }))
    expect(outcome).toEqual({ sent: true, duplicate: false })
    expect(mocks.persist).toHaveBeenCalledTimes(1)
  })

  it('sends nothing the second time inside the window', async () => {
    mocks.claim.mockResolvedValue({ state: 'duplicate' })
    const outcome = await sendManagerNotice({ email: EMAIL, onceKey: 'k' })
    expect(outcome).toEqual({ sent: false, duplicate: true })
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('gives the claim back when the email did not go, so the next run tries again', async () => {
    mocks.sendEmail.mockResolvedValue({ success: false, error: 'provider down' })
    const outcome = await sendManagerNotice({ email: EMAIL, onceKey: 'k' })
    expect(outcome).toMatchObject({ sent: false, duplicate: false, error: 'provider down' })
    expect(mocks.release).toHaveBeenCalledTimes(1)
    expect(mocks.persist).not.toHaveBeenCalled()
  })

  it('respects the email kill switch: not sent, claim released, no bypass', async () => {
    mocks.sendEmail.mockResolvedValue({ success: false, error: 'Email sending is currently suspended', code: 'email_suspended' })
    const outcome = await sendManagerNotice({ email: EMAIL, onceKey: 'k' })
    expect(outcome.sent).toBe(false)
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1)
    expect(mocks.release).toHaveBeenCalledTimes(1)
  })

  it('sends anyway when the claim cannot be made: a second email beats none', async () => {
    mocks.claim.mockRejectedValue(new Error('idempotency table unreadable'))
    const outcome = await sendManagerNotice({ email: EMAIL, onceKey: 'k' })
    expect(outcome.sent).toBe(true)
  })

  it('never throws when sending throws', async () => {
    mocks.sendEmail.mockRejectedValue(new Error('network'))
    await expect(sendManagerNotice({ email: EMAIL, onceKey: 'k' })).resolves.toMatchObject({ sent: false, error: 'network' })
    expect(mocks.release).toHaveBeenCalledTimes(1)
  })

  it('refuses a notice holding undefined, NaN or an invalid date, and sends nothing', async () => {
    const outcome = await sendManagerNotice({ email: { ...EMAIL, text: 'Sent Invalid Date' }, onceKey: 'k' })
    expect(outcome).toMatchObject({ sent: false, error: expect.stringContaining('malformed') })
    expect(mocks.sendEmail).not.toHaveBeenCalled()
    expect(mocks.claim).not.toHaveBeenCalled()
  })

  it('sends every time with no key', async () => {
    await sendManagerNotice({ email: EMAIL })
    await sendManagerNotice({ email: EMAIL })
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2)
    expect(mocks.claim).not.toHaveBeenCalled()
  })
})
