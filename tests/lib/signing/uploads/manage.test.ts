// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  getSigningDocument: vi.fn(),
  voidSigningDocument: vi.fn(),
  sendEmail: vi.fn(),
  insertEvent: vi.fn(),
  alert: vi.fn(),
  getDraft: vi.fn(),
  createDraft: vi.fn(),
  deleteDraft: vi.fn(),
  newest: vi.fn(),
  copyObject: vi.fn(),
  removeObjects: vi.fn(),
  update: vi.fn(),
  updateResult: { data: [{ id: 'new-draft' }] as unknown, error: null as unknown },
  order: [] as string[],
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      update: (payload: unknown) => {
        state.update(payload)
        return { eq: () => ({ select: async () => state.updateResult }) }
      },
    }),
  }),
}))
vi.mock('@/lib/supabase/settle-write', () => ({ reportWriteError: vi.fn() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: (...args: unknown[]) => state.sendEmail(...args) }))
vi.mock('@/lib/signing/service', () => ({
  getSigningDocument: (...args: unknown[]) => state.getSigningDocument(...args),
  voidSigningDocument: (...args: unknown[]) => state.voidSigningDocument(...args),
  emailRoutingFor: () => ({}),
}))
vi.mock('@/lib/signing/internal', () => ({
  alertSigningFault: (...args: unknown[]) => state.alert(...args),
  insertEvent: (...args: unknown[]) => state.insertEvent(...args),
}))
vi.mock('@/lib/signing/uploads/drafts', () => ({
  getDraft: (...args: unknown[]) => state.getDraft(...args),
  createDraft: (...args: unknown[]) => state.createDraft(...args),
  deleteDraft: (...args: unknown[]) => state.deleteDraft(...args),
  getNewestDraftIdInSeries: (...args: unknown[]) => state.newest(...args),
}))
vi.mock('@/lib/signing/uploads/storage', async () => {
  const actual = await vi.importActual<typeof import('@/lib/signing/uploads/storage')>('@/lib/signing/uploads/storage')
  return { ...actual, copyObject: (...args: unknown[]) => state.copyObject(...args), removeObjects: (...args: unknown[]) => state.removeObjects(...args) }
})
vi.mock('@/lib/signing/uploads/emails', () => ({
  buildUploadedWithdrawnEmail: (input: { recipientName: string; reason: string | null }) => ({
    subject: `Withdrawn for ${input.recipientName}`,
    text: input.reason ?? '',
    html: `<p>${input.reason ?? ''}</p>`,
  }),
}))

import { SigningError } from '@/lib/signing/errors'
import { startVersion, withdrawDocument } from '@/lib/signing/uploads/manage'

const DOC = '11111111-1111-4111-8111-111111111111'
const OLD_DRAFT = '22222222-2222-4222-8222-222222222222'
const NEW_DRAFT = '33333333-3333-4333-8333-333333333333'
const SERIES = '44444444-4444-4444-8444-444444444444'

function party(id: string, role: string, status: string, email: string | null = `${id}@example.com`) {
  return { id, role, status, name: `Name ${id}`, email, customer_id: null }
}

function document(over: Record<string, unknown> = {}) {
  return {
    id: DOC,
    kind: 'uploaded_document',
    status: 'part_signed',
    brand: 'staff',
    title: 'Services agreement',
    subject_type: 'signing_upload',
    context: {
      upload: { draft_id: OLD_DRAFT, message: null, sender_name: 'Pat', original_sha256: 'a', uploaded_sha256: 'b', page_count: 2, owner_party_id: 'owner' },
    },
    parties: [party('owner', 'company', 'signed'), party('a', 'client', 'signed'), party('b', 'client', 'pending'), party('c', 'client', 'declined')],
    ...over,
  }
}

function oldDraft() {
  return {
    id: OLD_DRAFT,
    seriesId: SERIES,
    title: 'Services agreement',
    brand: 'staff',
    message: 'Hello',
    vendorId: 'vendor-1',
    originalPdfPath: `signing_upload/${OLD_DRAFT}/55555555-5555-4555-8555-555555555555/original.pdf`,
    originalSha256: 'sha',
    pageCount: 2,
    pages: [{ page: 1 }, { page: 2 }],
    recipients: [{ key: 'k1', name: 'Sam', email: 'sam@example.com', role: 'client', signingForCompany: false, companyName: null, order: 1 }],
    fields: [
      { id: 'f-old-1', recipientKey: 'k1', type: 'signature', label: null, required: true, page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.05, value: null },
      { id: 'f-old-2', recipientKey: 'owner', type: 'text', label: 'Company number', required: false, page: 2, x: 0.1, y: 0.5, width: 0.3, height: 0.04, value: '12345678' },
    ],
    ownerSignedAt: '2026-12-04T10:00:00.000Z',
    ownerSignature: { signedAt: '2026-12-04T10:00:00.000Z' },
    sentDocumentId: DOC,
    updatedAt: '2026-12-04T10:00:00.000Z',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  state.order = []
  state.getSigningDocument.mockResolvedValue(document())
  state.voidSigningDocument.mockImplementation(async () => {
    state.order.push('void')
  })
  state.sendEmail.mockImplementation(async () => {
    state.order.push('email')
    return { success: true }
  })
  state.getDraft.mockResolvedValue({ ok: true, data: oldDraft() })
  state.newest.mockResolvedValue({ ok: true, data: { draftId: OLD_DRAFT } })
  state.createDraft.mockResolvedValue({ ok: true, data: { id: NEW_DRAFT, seriesId: SERIES } })
  state.copyObject.mockResolvedValue(true)
  state.removeObjects.mockResolvedValue(true)
  state.deleteDraft.mockResolvedValue({ ok: true, data: undefined })
  state.updateResult = { data: [{ id: NEW_DRAFT }], error: null }
})

describe('withdrawDocument', () => {
  it('withdraws first, then emails only the outside people who had already signed', async () => {
    const result = await withdrawDocument({ documentId: DOC, userId: 'u1', reason: ' Wrong fee ' })
    expect(result).toEqual({ ok: true, data: { failedNotices: [] } })
    expect(state.voidSigningDocument).toHaveBeenCalledWith({ documentId: DOC, userId: 'u1', reason: 'Wrong fee' })
    expect(state.order).toEqual(['void', 'email'])
    // a signed; b pending and c declined are not told; the owner is not emailed about his own document.
    expect(state.sendEmail).toHaveBeenCalledTimes(1)
    expect(state.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'a@example.com', subject: 'Withdrawn for Name a' })
    expect(state.insertEvent).toHaveBeenCalledTimes(1)
    expect(state.insertEvent.mock.calls[0][1]).toMatchObject({ documentId: DOC, partyId: 'a', event: 'sent', meta: { what: 'withdrawn_notice', to: 'a@example.com' } })
  })

  it('needs a reason and changes nothing without one', async () => {
    const result = await withdrawDocument({ documentId: DOC, userId: 'u1', reason: '   ' })
    expect(result).toMatchObject({ ok: false, message: 'Say why you are withdrawing this document.' })
    expect(state.voidSigningDocument).not.toHaveBeenCalled()
    expect(state.sendEmail).not.toHaveBeenCalled()
  })

  it('refuses a document that is no longer waiting, and emails nobody', async () => {
    state.getSigningDocument.mockResolvedValue(document({ status: 'completed' }))
    const result = await withdrawDocument({ documentId: DOC, userId: 'u1', reason: 'x' })
    expect(result).toMatchObject({ ok: false })
    expect(state.voidSigningDocument).not.toHaveBeenCalled()
    expect(state.sendEmail).not.toHaveBeenCalled()
  })

  it('refuses a document of another kind', async () => {
    state.getSigningDocument.mockResolvedValue(document({ kind: 'client_agreement' }))
    expect(await withdrawDocument({ documentId: DOC, userId: 'u1', reason: 'x' })).toMatchObject({ ok: false, code: 'not_found' })
    expect(state.voidSigningDocument).not.toHaveBeenCalled()
  })

  it('shows the withdraw refusal and sends no email when the void itself fails', async () => {
    state.voidSigningDocument.mockRejectedValue(new SigningError('not_open', 'Only a document that is still waiting to be signed can be withdrawn.'))
    const result = await withdrawDocument({ documentId: DOC, userId: 'u1', reason: 'x' })
    expect(result).toMatchObject({ ok: false, message: 'Only a document that is still waiting to be signed can be withdrawn.' })
    expect(state.sendEmail).not.toHaveBeenCalled()
  })

  it('keeps the withdrawal, names the person who could not be told, and raises an alert', async () => {
    state.sendEmail.mockResolvedValue({ success: false, error: 'bounced' })
    const result = await withdrawDocument({ documentId: DOC, userId: 'u1', reason: 'x' })
    expect(result).toEqual({ ok: true, data: { failedNotices: ['Name a'] } })
    expect(state.alert).toHaveBeenCalledTimes(1)
    expect(state.insertEvent).not.toHaveBeenCalled()
  })
})

describe('startVersion', () => {
  it('makes a draft in the same series with the same people and fields, new field ids, no values and no sign-off', async () => {
    const result = await startVersion({ documentId: DOC, userId: 'u1' })
    expect(result).toEqual({ ok: true, data: { draftId: NEW_DRAFT } })
    expect(state.createDraft).toHaveBeenCalledWith({ title: 'Services agreement', brand: 'staff', seriesId: SERIES, createdBy: 'u1' })
    expect(state.copyObject).toHaveBeenCalledWith(
      expect.stringContaining(`signing_upload/${OLD_DRAFT}/`),
      expect.stringMatching(new RegExp(`^signing_upload/${NEW_DRAFT}/[0-9a-f-]{36}/original\\.pdf$`))
    )
    // The raw upload goes too: Send reads it beside the original to fingerprint what was uploaded.
    expect(state.copyObject).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^signing_upload/${OLD_DRAFT}/[0-9a-f-]{36}/uploaded\\.pdf$`)),
      expect.stringMatching(new RegExp(`^signing_upload/${NEW_DRAFT}/[0-9a-f-]{36}/uploaded\\.pdf$`))
    )
    const patch = state.update.mock.calls[0][0] as Record<string, unknown> & { fields: Array<{ id: string; value: string | null }> }
    expect(patch.recipients).toEqual(oldDraft().recipients)
    expect(patch.fields.map((f) => f.id)).not.toContain('f-old-1')
    expect(patch.fields.map((f) => f.id)).not.toContain('f-old-2')
    expect(new Set(patch.fields.map((f) => f.id)).size).toBe(2)
    expect(patch.fields.every((f) => f.value === null)).toBe(true)
    expect(patch).not.toHaveProperty('owner_signed_at')
    expect(patch).not.toHaveProperty('owner_signature')
    expect(patch.original_sha256).toBe('sha')
    expect(patch.vendor_id).toBe('vendor-1')
  })

  it('returns the unsent newer draft that already exists instead of making another', async () => {
    state.newest.mockResolvedValue({ ok: true, data: { draftId: NEW_DRAFT } })
    state.getDraft.mockImplementation(async (id: string) => ({ ok: true, data: id === OLD_DRAFT ? oldDraft() : { ...oldDraft(), id: NEW_DRAFT, sentDocumentId: null } }))
    expect(await startVersion({ documentId: DOC, userId: 'u1' })).toEqual({ ok: true, data: { draftId: NEW_DRAFT } })
    expect(state.createDraft).not.toHaveBeenCalled()
  })

  it('refuses when a newer version has already been sent', async () => {
    state.newest.mockResolvedValue({ ok: true, data: { draftId: NEW_DRAFT } })
    state.getDraft.mockImplementation(async (id: string) => ({ ok: true, data: id === OLD_DRAFT ? oldDraft() : { ...oldDraft(), id: NEW_DRAFT, sentDocumentId: 'doc-2' } }))
    expect(await startVersion({ documentId: DOC, userId: 'u1' })).toMatchObject({ ok: false })
    expect(state.createDraft).not.toHaveBeenCalled()
  })

  it('removes the half-made draft and says so when the file cannot be copied', async () => {
    state.copyObject.mockResolvedValue(false)
    const result = await startVersion({ documentId: DOC, userId: 'u1' })
    expect(result).toMatchObject({ ok: false })
    expect(state.deleteDraft).toHaveBeenCalledWith(NEW_DRAFT)
    expect(state.update).not.toHaveBeenCalled()
  })

  it('removes the copied original and the draft when the raw upload cannot be copied', async () => {
    state.copyObject.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const result = await startVersion({ documentId: DOC, userId: 'u1' })
    expect(result).toMatchObject({ ok: false })
    expect(state.removeObjects).toHaveBeenCalled()
    expect(state.deleteDraft).toHaveBeenCalledWith(NEW_DRAFT)
    expect(state.update).not.toHaveBeenCalled()
  })

  it('removes the copied file and the draft when filling the draft fails', async () => {
    state.updateResult = { data: null, error: { message: 'boom' } }
    const result = await startVersion({ documentId: DOC, userId: 'u1' })
    expect(result).toMatchObject({ ok: false })
    expect(state.removeObjects).toHaveBeenCalled()
    expect(state.deleteDraft).toHaveBeenCalledWith(NEW_DRAFT)
  })
})
