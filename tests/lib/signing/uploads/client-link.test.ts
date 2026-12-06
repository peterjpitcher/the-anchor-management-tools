// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN, makeFakeAdmin } from './fake-admin'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/signing/uploads/access', () => ({ requireSigningUploadsAdmin: mocks.requireAdmin }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))

import {
  getClientContactsForSigning,
  listClientsForSigning,
  listUploadedDocumentsForClient,
} from '@/app/actions/signing-upload-client'

const VENDOR = '77777777-7777-4777-8777-777777777777'
const DOC_A = '88888888-8888-4888-8888-888888888881'
const DOC_B = '88888888-8888-4888-8888-888888888882'

let fake: ReturnType<typeof makeFakeAdmin>

function draft(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    series_id: id,
    title: `Agreement ${id}`,
    brand: 'staff',
    vendor_id: VENDOR,
    recipients: [{ key: 'k', name: 'Sam Signer', email: 'sam@example.com', role: 'client', signingForCompany: false, companyName: null, order: 1 }],
    sent_document_id: null,
    updated_at: '2026-12-01T10:00:00.000Z',
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  fake = makeFakeAdmin()
  mocks.createAdminClient.mockReturnValue(fake.client)
  mocks.requireAdmin.mockResolvedValue(ADMIN)
})

describe('access', () => {
  const everyAction: Array<[string, () => Promise<{ success?: boolean; code?: string; error?: string }>]> = [
    ['listUploadedDocumentsForClient', () => listUploadedDocumentsForClient(VENDOR)],
    ['getClientContactsForSigning', () => getClientContactsForSigning(VENDOR)],
    ['listClientsForSigning', () => listClientsForSigning()],
  ]

  it.each(everyAction)('%s refuses anyone who is not a super admin, before reading anything', async (_name, run) => {
    mocks.requireAdmin.mockRejectedValue(new Error('Insufficient permissions'))
    const result = await run()
    expect(result.success).toBe(false)
    expect(result.code).toBe('forbidden')
    expect(fake.calls).toHaveLength(0)
  })

  it('reports a signed-out caller as forbidden too, with the signed-out wording', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('Unauthorized'))
    const result = await listUploadedDocumentsForClient(VENDOR)
    expect(result).toMatchObject({ success: false, code: 'forbidden', error: 'Unauthorized' })
  })
})

describe('listUploadedDocumentsForClient', () => {
  it('returns an empty list for a client with no documents, reading nothing else', async () => {
    fake.queue('signing_upload_drafts', { data: [] })
    const result = await listUploadedDocumentsForClient(VENDOR)
    expect(result).toEqual({ success: true, data: [] })
    expect(fake.calls.some((c) => c.table === 'signing_documents')).toBe(false)
  })

  it('filters by the client and asks for newest first', async () => {
    fake.queue('signing_upload_drafts', { data: [] })
    await listUploadedDocumentsForClient(VENDOR)
    expect(fake.calls).toContainEqual({ table: 'signing_upload_drafts', method: 'eq', args: ['vendor_id', VENDOR] })
    expect(fake.calls).toContainEqual({ table: 'signing_upload_drafts', method: 'order', args: ['updated_at', { ascending: false }] })
  })

  it('lists drafts and sent documents newest first, with the status of each', async () => {
    fake.queue('signing_upload_drafts', {
      data: [
        draft('d-old', { updated_at: '2026-11-01T10:00:00.000Z' }),
        draft('d-sent', { sent_document_id: DOC_A, updated_at: '2026-11-02T10:00:00.000Z' }),
        draft('d-done', { sent_document_id: DOC_B, updated_at: '2026-11-03T10:00:00.000Z' }),
      ],
    })
    fake.queue('signing_documents', {
      data: [
        { id: DOC_A, status: 'part_signed', version: 2, expires_at: '2027-01-01T00:00:00.000Z', updated_at: '2026-12-03T10:00:00.000Z' },
        { id: DOC_B, status: 'completed', version: 1, expires_at: null, updated_at: '2026-12-02T10:00:00.000Z' },
      ],
    })
    fake.queue('signing_parties', {
      data: [
        { document_id: DOC_A, name: 'Pat Owner', role: 'company', status: 'signed' },
        { document_id: DOC_A, name: 'Sam Signer', role: 'client', status: 'signed' },
        { document_id: DOC_A, name: 'Kim Signer', role: 'client', status: 'pending' },
        { document_id: DOC_B, name: 'Lee Signer', role: 'client', status: 'signed' },
      ],
    })
    const result = await listUploadedDocumentsForClient(VENDOR)
    expect(result.success).toBe(true)
    const rows = result.data ?? []
    expect(rows.map((row) => row.draftId)).toEqual(['d-sent', 'd-done', 'd-old'])
    expect(rows[0]).toMatchObject({ status: 'part_signed', version: 2, signedCount: 1, signerCount: 2, signerNames: ['Sam Signer', 'Kim Signer'] })
    expect(rows[1]).toMatchObject({ status: 'completed' })
    expect(rows[2]).toMatchObject({ status: 'draft', documentId: null, signerNames: ['Sam Signer'] })
  })

  it('returns an error, not an empty list, when the database read fails', async () => {
    fake.queue('signing_upload_drafts', { data: null, error: { message: 'boom', code: 'XX000' } })
    const result = await listUploadedDocumentsForClient(VENDOR)
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
    expect(result.data).toBeUndefined()
  })

  it('returns an error when a later read fails', async () => {
    fake.queue('signing_upload_drafts', { data: [draft('d1', { sent_document_id: DOC_A })] })
    fake.queue('signing_documents', { data: null, error: { message: 'boom', code: 'XX000' } })
    const result = await listUploadedDocumentsForClient(VENDOR)
    expect(result.success).toBe(false)
    expect(result.data).toBeUndefined()
  })

  it('answers a malformed client id as not found without reading', async () => {
    const result = await listUploadedDocumentsForClient('nope')
    expect(result.success).toBe(false)
    expect(fake.calls).toHaveLength(0)
  })
})

describe('getClientContactsForSigning', () => {
  it('leaves out contacts without an email and keeps the order it was given', async () => {
    fake.queue('invoice_vendor_contacts', {
      data: [
        { id: 'c1', name: 'Pat Primary', email: 'pat@example.com', role: 'Director', is_primary: true },
        { id: 'c2', name: 'No Email', email: '', role: null, is_primary: false },
        { id: 'c3', name: null, email: '   ', role: null, is_primary: false },
        { id: 'c4', name: 'Sam Second', email: ' sam@example.com ', role: null, is_primary: false },
      ],
    })
    const result = await getClientContactsForSigning(VENDOR)
    expect(result).toEqual({
      success: true,
      data: [
        { id: 'c1', name: 'Pat Primary', email: 'pat@example.com', role: 'Director', isPrimary: true },
        { id: 'c4', name: 'Sam Second', email: 'sam@example.com', role: null, isPrimary: false },
      ],
    })
    expect(fake.calls).toContainEqual({ table: 'invoice_vendor_contacts', method: 'limit', args: [200] })
  })

  it('returns an error, not an empty list, when the read fails', async () => {
    fake.queue('invoice_vendor_contacts', { data: null, error: { message: 'boom', code: 'XX000' } })
    const result = await getClientContactsForSigning(VENDOR)
    expect(result.success).toBe(false)
    expect(result.data).toBeUndefined()
  })
})

describe('listClientsForSigning', () => {
  it('lists active clients and fails loudly when the read fails', async () => {
    fake.queue('invoice_vendors', { data: [{ id: VENDOR, name: 'Acme' }] })
    expect(await listClientsForSigning()).toEqual({ success: true, data: [{ id: VENDOR, name: 'Acme' }] })
    expect(fake.calls).toContainEqual({ table: 'invoice_vendors', method: 'eq', args: ['is_active', true] })

    fake.queue('invoice_vendors', { data: null, error: { message: 'boom', code: 'XX000' } })
    const failed = await listClientsForSigning()
    expect(failed.success).toBe(false)
    expect(failed.data).toBeUndefined()
  })
})
