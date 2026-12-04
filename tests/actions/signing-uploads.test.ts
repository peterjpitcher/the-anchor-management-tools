// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { ADMIN, DRAFT_ID, UPDATED, UPLOAD_ID, draftRow, makeFakeAdmin } from '../lib/signing/uploads/fake-admin'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  createAdminClient: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: mocks.logAuditEvent }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

import {
  confirmDraftFileUpload,
  createUploadDraft,
  deleteUploadDraft,
  getNewestUploadDraftInSeries,
  getUploadDraft,
  listUploadDrafts,
  requestDraftFileUpload,
  saveDraftFields,
  saveDraftRecipients,
  updateDraftDetails,
} from '@/app/actions/signing-uploads'

const TABLE = 'signing_upload_drafts'
const RAW = `signing_upload/${DRAFT_ID}/${UPLOAD_ID}/uploaded.pdf`
const PROCESSED = `signing_upload/${DRAFT_ID}/${UPLOAD_ID}/original.pdf`
const KEY = '44444444-4444-4444-8444-444444444444'
const FIELD_ID = '55555555-5555-4555-8555-555555555555'

let fake: ReturnType<typeof makeFakeAdmin>

async function pdfBytes(pages = 1): Promise<Buffer> {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i += 1) doc.addPage()
  return Buffer.from(await doc.save())
}

const geometry = [{ page: 1, cropBox: { x: 0, y: 0, width: 612, height: 792 }, rotation: 0, width: 612, height: 792 }]
const recipient = { key: KEY, name: 'Sam Signer', email: 'sam@example.com', role: 'client', signingForCompany: false, companyName: null, order: 1 }
const field = { id: FIELD_ID, recipientKey: KEY, type: 'signature', label: null, required: true, page: 1, x: 0.1, y: 0.1, width: 0.25, height: 0.06, value: null }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  fake = makeFakeAdmin()
  mocks.createAdminClient.mockReturnValue(fake.client)
  mocks.requireAdmin.mockResolvedValue(ADMIN)
})

const writes = (): string[] => fake.calls.filter((c) => c.table === TABLE && ['update', 'insert', 'delete'].includes(c.method)).map((c) => c.method)

describe('access', () => {
  const everyAction: Array<[string, () => Promise<{ success?: boolean; code?: string; error?: string }>]> = [
    ['createUploadDraft', () => createUploadDraft({ title: 'x', brand: 'staff' })],
    ['requestDraftFileUpload', () => requestDraftFileUpload({ draftId: DRAFT_ID, fileName: 'a.pdf', fileSize: 10 })],
    ['confirmDraftFileUpload', () => confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })],
    ['getUploadDraft', () => getUploadDraft(DRAFT_ID)],
    ['getNewestUploadDraftInSeries', () => getNewestUploadDraftInSeries(DRAFT_ID)],
    ['listUploadDrafts', () => listUploadDrafts('drafts')],
    ['updateDraftDetails', () => updateDraftDetails({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, title: 'y' })],
    ['saveDraftRecipients', () => saveDraftRecipients({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, recipients: [] })],
    ['saveDraftFields', () => saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [] })],
    ['deleteUploadDraft', () => deleteUploadDraft({ draftId: DRAFT_ID })],
  ]

  it.each(everyAction)('%s refuses a non-super-admin and touches nothing', async (_name, run) => {
    mocks.requireAdmin.mockRejectedValue(new Error('Insufficient permissions'))
    const result = await run()
    expect(result).toMatchObject({ success: false, error: 'Insufficient permissions', code: 'forbidden' })
    expect(mocks.createAdminClient).not.toHaveBeenCalled()
  })

  it.each(everyAction)('%s refuses when nobody is signed in', async (_name, run) => {
    mocks.requireAdmin.mockRejectedValue(new Error('Unauthorized'))
    expect(await run()).toMatchObject({ success: false, error: 'Unauthorized', code: 'forbidden' })
    expect(mocks.createAdminClient).not.toHaveBeenCalled()
  })
})

describe('createUploadDraft and the list', () => {
  it('creates a draft, audits it and returns its id', async () => {
    fake.queue(TABLE, { data: draftRow() })
    const result = await createUploadDraft({ title: 'Retainer', brand: 'staff' })
    expect(result).toEqual({ success: true, data: { draftId: DRAFT_ID } })
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resource_type: 'signing_upload_draft', operation_type: 'create' }))
  })

  it('returns an error, not success, when the insert fails', async () => {
    fake.queue(TABLE, { error: { message: 'down', code: '08006', details: null, hint: null } })
    const result = await createUploadDraft({ title: 'Retainer', brand: 'staff' })
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('lists drafts newest first and reports truncation', async () => {
    fake.queue(TABLE, { data: [draftRow()] }, { data: [{ id: DRAFT_ID, series_id: DRAFT_ID, created_at: UPDATED }] })
    const result = await listUploadDrafts('drafts')
    expect(result.success).toBe(true)
    expect(result.data?.truncated).toBe(false)
    expect(result.data?.rows[0]).toMatchObject({ draftId: DRAFT_ID, status: 'draft', version: 1 })
  })

  it('fails the list on a database error instead of returning an empty list', async () => {
    fake.queue(TABLE, { error: { message: 'down' } })
    expect(await listUploadDrafts('drafts')).toMatchObject({ success: false })
  })
})

describe('not found is a code, not a wording', () => {
  it('getUploadDraft says not_found for a draft that is not there and for a malformed id', async () => {
    fake.queue(TABLE, { data: null })
    expect(await getUploadDraft(DRAFT_ID)).toMatchObject({ success: false, code: 'not_found' })
    expect(await getUploadDraft('not-an-id')).toMatchObject({ success: false, code: 'not_found' })
  })

  it('getUploadDraft gives a read failure no code, so a page cannot take it for a missing draft', async () => {
    fake.queue(TABLE, { error: { message: 'down' } })
    const result = await getUploadDraft(DRAFT_ID)
    expect(result.success).toBe(false)
    expect(result.code).toBeUndefined()
  })

  it('finds the newest draft in a series, newest first', async () => {
    fake.queue(TABLE, { data: [{ id: KEY }] })
    expect(await getNewestUploadDraftInSeries(DRAFT_ID)).toEqual({ success: true, data: { draftId: KEY } })
    const order = fake.calls.find((c) => c.method === 'order')
    expect(order?.args).toEqual(['created_at', { ascending: false }])
  })

  it('says not_found for an empty series and an error without a code for a failed read', async () => {
    fake.queue(TABLE, { data: [] })
    expect(await getNewestUploadDraftInSeries(DRAFT_ID)).toMatchObject({ success: false, code: 'not_found' })
    fake.queue(TABLE, { error: { message: 'down' } })
    const failed = await getNewestUploadDraftInSeries(DRAFT_ID)
    expect(failed.success).toBe(false)
    expect(failed.code).toBeUndefined()
  })
})

describe('requestDraftFileUpload', () => {
  it('refuses over 20 MB and a non-PDF name', async () => {
    expect(await requestDraftFileUpload({ draftId: DRAFT_ID, fileName: 'a.pdf', fileSize: 20 * 1024 * 1024 + 1 })).toMatchObject({ code: 'too_large' })
    expect(await requestDraftFileUpload({ draftId: DRAFT_ID, fileName: 'a.docx', fileSize: 100 })).toMatchObject({ code: 'not_pdf' })
    expect(fake.calls).toHaveLength(0)
  })

  it('issues an upload token inside the draft folder', async () => {
    fake.queue(TABLE, { data: draftRow() })
    const result = await requestDraftFileUpload({ draftId: DRAFT_ID, fileName: 'Contract.PDF', fileSize: 1000 })
    expect(result.success).toBe(true)
    expect(result.data?.path).toMatch(new RegExp(`^signing_upload/${DRAFT_ID}/[0-9a-f-]{36}/uploaded\\.pdf$`))
    expect(result.data?.token).toBe('tok')
  })

  it('refuses a sent draft and fails when storage cannot issue a token', async () => {
    fake.queue(TABLE, { data: draftRow({ sent_document_id: UPLOAD_ID }) })
    expect(await requestDraftFileUpload({ draftId: DRAFT_ID, fileName: 'a.pdf', fileSize: 10 })).toMatchObject({ code: 'sent' })
    fake.queue(TABLE, { data: draftRow() })
    fake.storageFail.signedUpload = true
    expect(await requestDraftFileUpload({ draftId: DRAFT_ID, fileName: 'a.pdf', fileSize: 10 })).toMatchObject({ success: false })
  })
})

describe('confirmDraftFileUpload', () => {
  it('refuses an upload id that would leave the draft folder', async () => {
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: '../../other' })
    expect(result.success).toBe(false)
    expect(fake.calls).toHaveLength(0)
    expect(fake.bucket.download).not.toHaveBeenCalled()
  })

  it('adopts a good file: stores the original, updates the row, audits', async () => {
    fake.objects.set(RAW, await pdfBytes(2))
    fake.queue(TABLE, { data: draftRow() }, { data: draftRow({ original_pdf_path: PROCESSED, page_count: 2, pages: geometry }) })
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result.success).toBe(true)
    expect(fake.objects.has(PROCESSED)).toBe(true)
    const update = fake.calls.find((c) => c.method === 'update')?.args[0] as Record<string, unknown>
    expect(update).toMatchObject({ original_pdf_path: PROCESSED, page_count: 2 })
    expect(update.original_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'upload' }))
  })

  it('is safe to retry: a confirm that already landed changes nothing', async () => {
    fake.queue(TABLE, { data: draftRow({ original_pdf_path: PROCESSED, original_sha256: 'a'.repeat(64), page_count: 1, pages: geometry }) })
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result.success).toBe(true)
    expect(writes()).toEqual([])
  })

  it('measures the size on the stored object, not on the claim, and removes it', async () => {
    fake.objects.set(RAW, Buffer.alloc(20 * 1024 * 1024 + 1))
    fake.queue(TABLE, { data: draftRow() })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ success: false, code: 'too_large' })
    expect(fake.objects.has(RAW)).toBe(false)
    expect(writes()).toEqual([])
  })

  it('refuses an oversized file from storage metadata without downloading it', async () => {
    fake.objects.set(RAW, Buffer.from('small stand-in'))
    fake.sizeOverrides.set(RAW, 25 * 1024 * 1024)
    fake.queue(TABLE, { data: draftRow() })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ success: false, code: 'too_large' })
    expect(fake.bucket.download).not.toHaveBeenCalled()
    expect(fake.objects.has(RAW)).toBe(false)
    expect(writes()).toEqual([])
  })

  it('returns an error, not success, when the stored size cannot be checked', async () => {
    fake.objects.set(RAW, Buffer.from('anything'))
    fake.storageFail.info = true
    fake.queue(TABLE, { data: draftRow() })
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
    expect(fake.bucket.download).not.toHaveBeenCalled()
  })

  it('returns each inspection code and removes the refused file', async () => {
    fake.objects.set(RAW, Buffer.from('this is plain text'))
    fake.queue(TABLE, { data: draftRow() })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ code: 'not_pdf' })
    expect(fake.objects.has(RAW)).toBe(false)

    fake.objects.set(RAW, await pdfBytes(101))
    fake.queue(TABLE, { data: draftRow() })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ code: 'too_many_pages' })

    const truncated = (await pdfBytes(3)).subarray(0, 120)
    fake.objects.set(RAW, truncated)
    fake.queue(TABLE, { data: draftRow() })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ code: 'unreadable' })
  })

  it('says no_file when nothing was stored', async () => {
    fake.queue(TABLE, { data: draftRow() })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ code: 'no_file' })
  })

  it('refuses a sent draft', async () => {
    fake.queue(TABLE, { data: draftRow({ sent_document_id: UPLOAD_ID }) })
    expect(await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).toMatchObject({ code: 'sent' })
  })

  it('returns an error and leaves the draft on its old file when storage cannot write the original', async () => {
    fake.objects.set(RAW, await pdfBytes())
    fake.queue(TABLE, { data: draftRow() })
    fake.storageFail.upload = true
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result.success).toBe(false)
    expect(writes()).toEqual([])
  })

  it('returns an error, not success, when the row cannot be written, and drops this attempt\'s files', async () => {
    fake.objects.set(RAW, await pdfBytes())
    fake.queue(TABLE, { data: draftRow() }, { error: { message: 'down', code: '08006', details: null, hint: null } })
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result.success).toBe(false)
    expect(fake.objects.has(PROCESSED)).toBe(false)
    expect(fake.objects.has(RAW)).toBe(false)
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('keeps the files and reports success when an overlapping confirm of the same upload won the race', async () => {
    fake.objects.set(RAW, await pdfBytes())
    const adopted = draftRow({ original_pdf_path: PROCESSED, original_sha256: 'a'.repeat(64), page_count: 1, pages: geometry, updated_at: '2026-12-04T10:00:05.000000+00:00' })
    // Read the old draft; the conditional update matches nothing (the winner got there first);
    // the explanation read and the re-read both see the draft already pointing at this upload.
    fake.queue(TABLE, { data: draftRow() }, { data: null }, { data: adopted }, { data: adopted })
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result.success).toBe(true)
    expect(fake.objects.has(PROCESSED)).toBe(true)
    expect(fake.objects.has(RAW)).toBe(true)
    expect(fake.removed).toEqual([])
  })

  it('still drops this attempt\'s files when it lost to a change that did not adopt them', async () => {
    fake.objects.set(RAW, await pdfBytes())
    const moved = draftRow({ updated_at: '2026-12-04T10:00:05.000000+00:00' })
    fake.queue(TABLE, { data: draftRow() }, { data: null }, { data: moved }, { data: moved }, { data: moved })
    const result = await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })
    expect(result).toMatchObject({ success: false, code: 'stale' })
    expect(fake.objects.has(PROCESSED)).toBe(false)
    expect(fake.objects.has(RAW)).toBe(false)
  })

  it('removes the previous attempt\'s files once the row has moved', async () => {
    const OLD = '66666666-6666-4666-8666-666666666666'
    const oldOriginal = `signing_upload/${DRAFT_ID}/${OLD}/original.pdf`
    fake.objects.set(RAW, await pdfBytes())
    fake.queue(
      TABLE,
      { data: draftRow({ original_pdf_path: oldOriginal, original_sha256: 'b'.repeat(64), page_count: 1, pages: geometry }) },
      { data: draftRow({ original_pdf_path: PROCESSED, page_count: 1, pages: geometry }) }
    )
    expect((await confirmDraftFileUpload({ draftId: DRAFT_ID, uploadId: UPLOAD_ID })).success).toBe(true)
    expect(fake.removed).toContainEqual([`signing_upload/${DRAFT_ID}/${OLD}/uploaded.pdf`, oldOriginal])
  })
})

describe('changes to a draft', () => {
  it('returns stale when the draft moved on, and nothing is claimed saved', async () => {
    fake.queue(TABLE, { data: draftRow() }, { data: null }, { data: draftRow({ updated_at: '2026-12-04T10:05:00.000000+00:00' }) })
    const result = await saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [] })
    expect(result).toMatchObject({ success: false, code: 'stale' })
    expect(fake.calls.some((c) => c.method === 'eq' && c.args[0] === 'updated_at' && c.args[1] === UPDATED)).toBe(true)
  })

  it('returns sent for a sent draft in every change', async () => {
    const sent = draftRow({ sent_document_id: UPLOAD_ID })
    fake.queue(TABLE, { data: sent }, { data: sent })
    expect(await saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [] })).toMatchObject({ code: 'sent' })
    expect(await saveDraftRecipients({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, recipients: [] })).toMatchObject({ code: 'sent' })
    fake.queue(TABLE, { data: null }, { data: sent })
    expect(await updateDraftDetails({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, title: 'New' })).toMatchObject({ code: 'sent' })
  })

  it('returns an error, not success, when the database write fails', async () => {
    fake.queue(TABLE, { data: draftRow() }, { error: { message: 'down', code: '08006' } })
    const result = await saveDraftRecipients({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, recipients: [recipient] as never })
    expect(result.success).toBe(false)
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('saves partial layouts: a signer with no signature field yet is allowed', async () => {
    const withPeople = draftRow({ recipients: [recipient], page_count: 1, pages: geometry })
    fake.queue(TABLE, { data: withPeople }, { data: { ...withPeople, fields: [] } })
    const result = await saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [] })
    expect(result.success).toBe(true)
  })

  it('refuses structural problems: a page that does not exist, and a text field with no label', async () => {
    const withPeople = draftRow({ recipients: [recipient], page_count: 1, pages: geometry })
    fake.queue(TABLE, { data: withPeople }, { data: withPeople })
    expect(await saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [{ ...field, page: 3 }] as never })).toMatchObject({ code: 'invalid_fields' })
    expect(await saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [{ ...field, type: 'text', label: '' }] as never })).toMatchObject({ code: 'invalid_fields' })
    expect(writes()).toEqual([])
  })

  it('refuses a value on a field that is not the owner\'s', async () => {
    const withPeople = draftRow({ recipients: [recipient], page_count: 1, pages: geometry })
    fake.queue(TABLE, { data: withPeople })
    const result = await saveDraftFields({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, fields: [{ ...field, type: 'text', label: 'VAT', value: 'x' }] as never })
    expect(result).toMatchObject({ success: false, code: 'invalid_fields' })
  })

  it('takes a removed person\'s remaining fields with them in the same write', async () => {
    const withField = draftRow({ recipients: [recipient], fields: [field], page_count: 1, pages: geometry })
    fake.queue(TABLE, { data: withField }, { data: draftRow() })
    const result = await saveDraftRecipients({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, recipients: [] })
    expect(result.success).toBe(true)
    const update = fake.calls.find((c) => c.method === 'update')?.args[0] as Record<string, unknown>
    expect(update.fields).toEqual([])
  })

  it('refuses a company signer with no company name and more than six people', async () => {
    expect(await saveDraftRecipients({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, recipients: [{ ...recipient, signingForCompany: true }] as never })).toMatchObject({ code: 'invalid_recipients' })
    const seven = Array.from({ length: 7 }, (_, i) => ({ ...recipient, key: `44444444-4444-4444-8444-44444444444${i}` }))
    expect(await saveDraftRecipients({ draftId: DRAFT_ID, expectedUpdatedAt: UPDATED, recipients: seven as never })).toMatchObject({ code: 'invalid_recipients' })
  })

  it('deletes an unsent draft and refuses a sent one', async () => {
    fake.queue(TABLE, { data: [{ id: DRAFT_ID }] })
    expect(await deleteUploadDraft({ draftId: DRAFT_ID })).toEqual({ success: true })
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'delete' }))
    fake.queue(TABLE, { data: [] }, { data: draftRow({ sent_document_id: UPLOAD_ID }) })
    expect(await deleteUploadDraft({ draftId: DRAFT_ID })).toMatchObject({ success: false, code: 'sent' })
  })

  it('does not report a delete that the database refused', async () => {
    fake.queue(TABLE, { error: { message: 'down' } })
    expect(await deleteUploadDraft({ draftId: DRAFT_ID })).toMatchObject({ success: false })
  })
})
