// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  getDraft: vi.fn(),
  readObject: vi.fn(),
  readImage: vi.fn(),
  preview: vi.fn(),
  alert: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/lib/signing/uploads/drafts', () => ({ getDraft: mocks.getDraft }))
vi.mock('@/lib/signing/uploads/storage', async (importOriginal) => ({ ...(await importOriginal<object>()), readObject: mocks.readObject }))
vi.mock('@/lib/signing/uploads/ownership', () => ({ readOwnerSignatureImage: mocks.readImage }))
vi.mock('@/lib/signing/uploads/owner-signed', () => ({ buildOwnerPreview: mocks.preview, buildOwnerSignedPdf: vi.fn() }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { GET } from '@/app/api/signing/uploads/[draftId]/preview/route'
import { fieldsFingerprint } from '@/lib/signing/uploads/owner-signoff'

const DRAFT_ID = '22222222-2222-4222-8222-222222222222'
const UPLOAD_ID = '33333333-3333-4333-8333-333333333333'
const fields = [
  { id: 'a', recipientKey: 'owner', type: 'signature', label: null, required: true, page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.05, value: null },
]
const draft = (extra: Record<string, unknown> = {}) => ({
  id: DRAFT_ID,
  title: 'Retainer',
  originalPdfPath: `signing_upload/${DRAFT_ID}/${UPLOAD_ID}/original.pdf`,
  originalSha256: 'o'.repeat(64),
  pages: [],
  fields,
  sentDocumentId: null,
  ownerSignedAt: '2026-12-04T10:00:00.000Z',
  ownerSignature: { typedName: 'Peter Pitcher', signatureImageSha256: 'i'.repeat(64), originalSha256: 'o'.repeat(64), fieldsSha256: fieldsFingerprint(fields as never) },
  ...extra,
})
const call = (): Promise<Response> => GET(new Request('http://x') as never, { params: Promise.resolve({ draftId: DRAFT_ID }) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mocks.requireAdmin.mockResolvedValue({ userId: 'u', email: null })
  mocks.getDraft.mockResolvedValue({ ok: true, data: draft() })
  mocks.readObject.mockResolvedValue({ ok: true, bytes: Buffer.from('orig'), sha256: 'o'.repeat(64) })
  mocks.readImage.mockResolvedValue({ ok: true, png: Buffer.from('png'), sha256: 'i'.repeat(64) })
  mocks.preview.mockResolvedValue(Buffer.from('%PDF-preview'))
  mocks.alert.mockResolvedValue(true)
})

describe('GET /api/signing/uploads/[draftId]/preview', () => {
  it('refuses a non-super-admin with 403 and a nobody with 401, building nothing', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('Insufficient permissions'))
    expect((await call()).status).toBe(403)
    mocks.requireAdmin.mockRejectedValue(new Error('Unauthorized'))
    expect((await call()).status).toBe(401)
    expect(mocks.preview).not.toHaveBeenCalled()
  })

  it('streams the preview, never cached', async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('%PDF-preview')
  })

  it('answers 409 when he has not signed off', async () => {
    mocks.getDraft.mockResolvedValue({ ok: true, data: draft({ ownerSignedAt: null, ownerSignature: null }) })
    expect((await call()).status).toBe(409)
    expect(mocks.preview).not.toHaveBeenCalled()
  })

  it('answers 409 when the fields changed after he signed', async () => {
    mocks.getDraft.mockResolvedValue({ ok: true, data: draft({ fields: [...fields, { ...fields[0], id: 'b' }] }) })
    expect((await call()).status).toBe(409)
  })

  it('answers 409 when his saved signature changed', async () => {
    mocks.readImage.mockResolvedValue({ ok: false, reason: 'changed' })
    expect((await call()).status).toBe(409)
  })

  it('fails visibly and raises an alert when the file cannot be read or the build fails', async () => {
    mocks.readObject.mockResolvedValue({ ok: false, reason: 'failed' })
    expect((await call()).status).toBe(500)
    mocks.readObject.mockResolvedValue({ ok: true, bytes: Buffer.from('orig'), sha256: 'x' })
    mocks.preview.mockRejectedValue(new Error('boom'))
    expect((await call()).status).toBe(500)
    expect(mocks.alert).toHaveBeenCalledTimes(2)
  })
})
