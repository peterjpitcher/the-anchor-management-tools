// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  signOff: vi.fn(),
  send: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/lib/signing/uploads/owner-signoff', () => ({ signOffDraft: mocks.signOff }))
vi.mock('@/lib/signing/uploads/send', () => ({ sendUploadedDocument: mocks.send }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.logAuditEvent }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('next/headers', () => ({
  headers: async () =>
    new Headers({ 'x-forwarded-for': '203.0.113.9', 'user-agent': 'Safari', 'x-vercel-ip-city': 'Staines', 'x-vercel-ip-country': 'GB' }),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { sendUploadedDocument, signOwnerPart } from '@/app/actions/signing-upload-send'

const ADMIN = { userId: '11111111-1111-4111-8111-111111111111', email: 'owner@example.com' }
const DRAFT_ID = '22222222-2222-4222-8222-222222222222'
const UPDATED = '2026-12-04T10:00:00.123456+00:00'
const signInput = { draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, typedName: 'Peter Pitcher', agreed: true as const, agreedText: 'words', values: {} }
const sendInput = { draftId: DRAFT_ID, expectedUpdatedAt: UPDATED }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAdmin.mockResolvedValue(ADMIN)
})

describe('access', () => {
  it.each([
    ['signOwnerPart', () => signOwnerPart(signInput)],
    ['sendUploadedDocument', () => sendUploadedDocument(sendInput)],
  ])('%s refuses someone who is not a super admin and does nothing', async (_name, call) => {
    mocks.requireAdmin.mockRejectedValue(new Error('Insufficient permissions'))
    expect(await call()).toEqual({ success: false, error: 'Insufficient permissions', code: 'forbidden' })
    expect(mocks.signOff).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['signOwnerPart', () => signOwnerPart(signInput)],
    ['sendUploadedDocument', () => sendUploadedDocument(sendInput)],
  ])('%s refuses nobody signed in as Unauthorized', async (_name, call) => {
    mocks.requireAdmin.mockRejectedValue(new Error('Unauthorized'))
    expect(await call()).toEqual({ success: false, error: 'Unauthorized', code: 'forbidden' })
  })
})

describe('signOwnerPart', () => {
  it('passes his address and device from the request to the sign-off and audits it without names or values', async () => {
    mocks.signOff.mockResolvedValue({ ok: true, data: { id: DRAFT_ID, ownerSignature: { originalSha256: 'a', fieldsSha256: 'b', typedName: 'Peter Pitcher' } } })
    const result = await signOwnerPart(signInput)
    expect(result.success).toBe(true)
    expect(mocks.signOff).toHaveBeenCalledWith(
      expect.objectContaining({ userId: ADMIN.userId, typedName: 'Peter Pitcher', evidence: expect.objectContaining({ ip: '203.0.113.9', userAgent: 'Safari', city: 'Staines', country: 'GB' }) })
    )
    const audit = mocks.logAuditEvent.mock.calls[0][0]
    expect(audit).toMatchObject({ user_id: ADMIN.userId, resource_type: 'signing_upload_draft', resource_id: DRAFT_ID })
    expect(JSON.stringify(audit)).not.toContain('Peter Pitcher')
  })

  it('returns a refusal with its code and audits nothing', async () => {
    mocks.signOff.mockResolvedValue({ ok: false, code: 'stale', message: 'Someone changed this draft.' })
    expect(await signOwnerPart(signInput)).toEqual({ success: false, error: 'Someone changed this draft.', code: 'stale' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses without the agreement tick', async () => {
    const result = await signOwnerPart({ ...signInput, agreed: false as unknown as true })
    expect(result.success).toBe(false)
    expect(mocks.signOff).not.toHaveBeenCalled()
  })

  it('refuses a malformed draft id', async () => {
    expect((await signOwnerPart({ ...signInput, draftId: 'nope' })).success).toBe(false)
    expect(mocks.signOff).not.toHaveBeenCalled()
  })

  it('shows an error when the sign-off throws', async () => {
    mocks.signOff.mockRejectedValue(new Error('boom'))
    const result = await signOwnerPart(signInput)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/not saved/)
  })
})

describe('sendUploadedDocument', () => {
  it('sends and audits counts only', async () => {
    mocks.send.mockResolvedValue({
      ok: true,
      data: { documentId: 'doc-1', deliveries: [{ partyId: 'p', name: 'Sam', email: 'sam@example.com', email_status: 'failed' }] },
    })
    const result = await sendUploadedDocument(sendInput)
    expect(result.success).toBe(true)
    expect(result.data?.documentId).toBe('doc-1')
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, user: ADMIN }))
    const audit = mocks.logAuditEvent.mock.calls[0][0]
    expect(audit.additional_info).toMatchObject({ documentId: 'doc-1', signers: 1, emailsFailed: 1 })
    expect(JSON.stringify(audit)).not.toContain('sam@example.com')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/documents-to-sign')
  })

  it.each(['stale', 'sent', 'not_signed_off', 'signoff_stale', 'missing_signature_field'] as const)('passes the %s refusal through', async (code) => {
    mocks.send.mockResolvedValue({ ok: false, code, message: `refused ${code}` })
    expect(await sendUploadedDocument(sendInput)).toEqual({ success: false, error: `refused ${code}`, code })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('shows an error and audits no success when Send throws', async () => {
    mocks.send.mockRejectedValue(new Error('boom'))
    const result = await sendUploadedDocument(sendInput)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/nothing was sent/)
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })
})
