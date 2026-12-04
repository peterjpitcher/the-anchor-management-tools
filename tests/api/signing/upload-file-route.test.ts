// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { ADMIN, DRAFT_ID, UPLOAD_ID, draftRow, makeFakeAdmin } from '../../lib/signing/uploads/fake-admin'
import { createHash } from 'node:crypto'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  createAdminClient: vi.fn(),
  reportCronFailure: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.reportCronFailure }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { GET } from '@/app/api/signing/uploads/[draftId]/file/route'

const PATH = `signing_upload/${DRAFT_ID}/${UPLOAD_ID}/original.pdf`
const BYTES = Buffer.from('%PDF-1.7 pretend pdf bytes')
const SHA = createHash('sha256').update(BYTES).digest('hex')
const geometry = [{ page: 1, cropBox: { x: 0, y: 0, width: 612, height: 792 }, rotation: 0, width: 612, height: 792 }]
const READY = draftRow({ original_pdf_path: PATH, original_sha256: SHA, page_count: 1, pages: geometry, title: 'Retainer' })

let fake: ReturnType<typeof makeFakeAdmin>
const call = (id = DRAFT_ID): Promise<Response> =>
  GET(new NextRequest(`http://localhost/api/signing/uploads/${id}/file`), { params: Promise.resolve({ draftId: id }) })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  fake = makeFakeAdmin()
  mocks.createAdminClient.mockReturnValue(fake.client)
  mocks.requireAdmin.mockResolvedValue(ADMIN)
  mocks.reportCronFailure.mockResolvedValue(true)
})

describe('GET /api/signing/uploads/[draftId]/file', () => {
  it('is 401 with no session and 403 for a non-super-admin', async () => {
    mocks.requireAdmin.mockRejectedValueOnce(new Error('Unauthorized'))
    expect((await call()).status).toBe(401)
    mocks.requireAdmin.mockRejectedValueOnce(new Error('Insufficient permissions'))
    expect((await call()).status).toBe(403)
    expect(mocks.createAdminClient).not.toHaveBeenCalled()
  })

  it('is 404 for a bad id, a missing draft, a draft with no file and a missing object', async () => {
    expect((await call('nope')).status).toBe(404)
    fake.queue('signing_upload_drafts', { data: null })
    expect((await call()).status).toBe(404)
    fake.queue('signing_upload_drafts', { data: draftRow() })
    expect((await call()).status).toBe(404)
    fake.queue('signing_upload_drafts', { data: READY })
    expect((await call()).status).toBe(404)
  })

  it('streams the correct bytes', async () => {
    fake.queue('signing_upload_drafts', { data: READY })
    fake.objects.set(PATH, BYTES)
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('content-length')).toBeNull()
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true)
  })

  it('returns a plain error and raises the alert when the file does not match its fingerprint', async () => {
    fake.queue('signing_upload_drafts', { data: READY })
    fake.objects.set(PATH, Buffer.from('%PDF-1.7 something else'))
    const response = await call()
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('could not be loaded')
    expect(mocks.reportCronFailure).toHaveBeenCalled()
  })

  it('fails with an alert when storage cannot be read, and when the database cannot', async () => {
    fake.queue('signing_upload_drafts', { data: READY })
    fake.storageFail.download = true
    expect((await call()).status).toBe(500)
    expect(mocks.reportCronFailure).toHaveBeenCalled()
    fake.queue('signing_upload_drafts', { error: { message: 'down' } })
    expect((await call()).status).toBe(500)
  })

  it('never follows a path outside the draft folder', async () => {
    fake.queue('signing_upload_drafts', { data: { ...READY, original_pdf_path: `signing_upload/${UPLOAD_ID}/${UPLOAD_ID}/original.pdf` } })
    expect((await call()).status).toBe(500)
    expect(fake.bucket.download).not.toHaveBeenCalled()
  })
})
