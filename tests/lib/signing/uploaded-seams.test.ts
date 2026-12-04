// @vitest-environment node
// Server code: Buffers and pdf-lib must share one set of typed-array classes, which jsdom splits.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

/**
 * The seams service.ts has for uploaded documents. The builders behind them belong to other
 * streams and are mocked here: what matters is that the service calls them for this kind, with
 * the right inputs, and keeps doing exactly what it did for every other kind.
 */

type Row = Record<string, unknown>
type AnyMock = import('vitest').Mock<(...args: any[]) => any> // eslint-disable-line @typescript-eslint/no-explicit-any -- loose mock signature, as in service.test.ts

const state = vi.hoisted(() => ({
  client: null as unknown,
  sendEmail: null as unknown as AnyMock,
  generatePdf: null as unknown as AnyMock,
  finalBuild: null as unknown as AnyMock,
  copies: null as unknown as AnyMock,
  requestEmail: null as unknown as AnyMock,
  hook: null as unknown as AnyMock,
}))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.client }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: (...args: unknown[]) => state.sendEmail(...args) }))
vi.mock('@/lib/email/invoice-sender', () => ({ invoiceEmailRouting: () => ({ from: 'Orange Jelly <billing@example.test>', provider: 'graph' }) }))
vi.mock('@/lib/pdf-generator', () => ({
  generatePDFFromHTML: (...args: unknown[]) => state.generatePdf(...args),
  createPdfBrowser: async () => ({}),
  closePdfBrowser: async () => undefined,
}))
vi.mock('@/lib/signing/subject-state', () => ({ findSubjectClosure: async () => null }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: async () => undefined }))
vi.mock('@/lib/signing/completion-hooks', () => ({
  runCompletionHook: (...args: unknown[]) => state.hook(...args),
  runDeclineHook: async () => undefined,
}))
vi.mock('@/lib/signing/uploads/final-build', () => ({ buildUploadedFinalPdf: (...args: unknown[]) => state.finalBuild(...args) }))
vi.mock('@/lib/signing/uploads/copies', () => ({ sendUploadedCopies: (...args: unknown[]) => state.copies(...args) }))
vi.mock('@/lib/signing/uploads/emails', () => ({ buildUploadedRequestEmail: (...args: unknown[]) => state.requestEmail(...args) }))

import { emailRoutingFor, finaliseSigningDocument, sendSigningLinkEmail } from '@/lib/signing/service'
import { buildUploadedContext } from '@/lib/signing/uploads/context'
import { sha256Hex } from '@/lib/signing/tokens'
import type { SigningDocumentRow, SigningPartyRow } from '@/lib/signing/types'

const SERIES = '11111111-1111-4111-8111-111111111111'
const DOC = '22222222-2222-4222-8222-222222222222'
const OWNER_PARTY = '33333333-3333-4333-8333-333333333333'
const SIGNER = '44444444-4444-4444-8444-444444444444'
const SOURCE = Buffer.from('%PDF-1.7 owner-signed copy')
const FINAL = Buffer.from('%PDF-1.7 the finished copy')

let db: FakeDb
let files: Map<string, Buffer>

function uploadedDocument(overrides: Partial<SigningDocumentRow> = {}): SigningDocumentRow {
  return {
    id: DOC,
    kind: 'uploaded_document',
    mode: 'sign',
    brand: 'staff',
    title: 'Retainer',
    summary: null,
    subject_type: 'signing_upload',
    subject_id: SERIES,
    series_key: 'uploaded_document',
    version: 1,
    template_id: null,
    template_version: null,
    context: buildUploadedContext({
      draft_id: '55555555-5555-4555-8555-555555555555',
      message: 'Please sign by Friday.',
      sender_name: 'Peter Pitcher',
      original_sha256: 'a'.repeat(64),
      uploaded_sha256: 'b'.repeat(64),
      page_count: 2,
      owner_party_id: OWNER_PARTY,
    }),
    status: 'completed',
    source_pdf_path: `signing_upload/${SERIES}/${DOC}/document.pdf`,
    source_sha256: sha256Hex(SOURCE),
    final_pdf_path: null,
    final_sha256: null,
    supersedes_id: null,
    expires_at: '2026-12-30T00:00:00.000Z',
    sent_at: '2026-12-04T10:00:00.000Z',
    completed_at: '2026-12-04T11:00:00.000Z',
    completion_applied_at: null,
    copies_sent_at: null,
    voided_at: null,
    voided_by: null,
    void_reason: null,
    created_by: null,
    created_at: '2026-12-04T10:00:00.000Z',
    updated_at: '2026-12-04T10:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  db = createFakeDb({})
  files = new Map()
  state.client = {
    from: (table: string) => db.client.from(table),
    rpc: db.client.rpc,
    storage: {
      from: () => ({
        upload: async (path: string, content: Buffer) => {
          files.set(path, Buffer.from(content))
          return { error: null }
        },
        download: async (path: string) => {
          const file = files.get(path)
          if (!file) return { data: null, error: { message: 'Object not found' } }
          return { data: { arrayBuffer: async () => file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) }, error: null }
        },
      }),
    },
    auth: { admin: { getUserById: async () => ({ data: { user: null } }) } },
  }
  state.sendEmail = vi.fn(async () => ({ success: true, messageId: 'm1' }))
  state.generatePdf = vi.fn(async () => Buffer.from('record page'))
  state.finalBuild = vi.fn(async () => FINAL)
  state.copies = vi.fn(async () => [])
  state.requestEmail = vi.fn(() => ({ subject: 'Please sign: Retainer', text: 'text body', html: '<p>html body</p>' }))
  state.hook = vi.fn(async () => undefined)
})

describe('emailRoutingFor', () => {
  it('sends an uploaded document for Orange Jelly from the Orange Jelly invoice identity', () => {
    expect(emailRoutingFor({ kind: 'uploaded_document', brand: 'staff', subject_type: 'signing_upload' })).toEqual({
      from: 'Orange Jelly <billing@example.test>',
      provider: 'graph',
    })
  })

  it('sends an uploaded document for the Anchor with the venue defaults', () => {
    expect(emailRoutingFor({ kind: 'uploaded_document', brand: 'guest', subject_type: 'signing_upload' })).toEqual({})
  })

  it('keeps the invoice identity for a vendor or quote document, and the defaults for the rest', () => {
    expect(emailRoutingFor({ kind: 'client_agreement', brand: 'staff', subject_type: 'invoice_vendor' })).toMatchObject({ from: expect.any(String) })
    expect(emailRoutingFor({ kind: 'private_booking_contract', brand: 'guest', subject_type: 'private_booking' })).toEqual({})
  })
})

describe('sendSigningLinkEmail for an uploaded document', () => {
  const party = { id: SIGNER, name: 'Casey Client', email: 'casey@example.com', customer_id: null }

  it('builds the email with the uploaded builder, carrying the sender name and personal message', async () => {
    const result = await sendSigningLinkEmail({
      document: uploadedDocument({ status: 'sent' }),
      party,
      rawToken: 'a'.repeat(43),
      expiresAt: '2026-12-30T00:00:00.000Z',
      isReminder: false,
    })

    expect(result).toEqual({ success: true })
    expect(state.requestEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        brand: 'staff',
        recipientName: 'Casey Client',
        title: 'Retainer',
        senderName: 'Peter Pitcher',
        message: 'Please sign by Friday.',
        isReminder: false,
        signingUrl: expect.stringContaining('a'.repeat(43)),
      })
    )
    expect(state.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'casey@example.com',
        subject: 'Please sign: Retainer',
        from: 'Orange Jelly <billing@example.test>',
        logRedactions: ['a'.repeat(43)],
      })
    )
  })

  it('passes no sender and no message when the document holds none', async () => {
    await sendSigningLinkEmail({
      document: uploadedDocument({ status: 'sent', context: {} }),
      party,
      rawToken: 'b'.repeat(43),
      expiresAt: '2026-12-30T00:00:00.000Z',
      isReminder: true,
    })

    expect(state.requestEmail).toHaveBeenCalledWith(expect.objectContaining({ senderName: null, message: null, isReminder: true }))
  })

  it('uses the ordinary request email for every other kind', async () => {
    await sendSigningLinkEmail({
      document: uploadedDocument({ kind: 'private_booking_waiver', subject_type: 'private_booking', status: 'sent' }),
      party,
      rawToken: 'c'.repeat(43),
      expiresAt: '2026-12-30T00:00:00.000Z',
      isReminder: false,
    })

    expect(state.requestEmail).not.toHaveBeenCalled()
    expect((state.sendEmail.mock.calls[0][0] as { subject: string }).subject).toBe('Please read and sign: Retainer')
  })
})

describe('finaliseSigningDocument for an uploaded document', () => {
  function seed(): void {
    db.rows('signing_documents').push(uploadedDocument() as unknown as Row)
    const base = {
      document_id: DOC,
      email: null,
      phone: null,
      employee_id: null,
      customer_id: null,
      hashed_token: null,
      witnessed_by: null,
      identity_check: 'none',
      status: 'signed',
      created_at: '2026-12-04T10:00:00.000Z',
    }
    db.rows('signing_parties').push(
      { ...base, id: OWNER_PARTY, role: 'company', name: 'Peter Pitcher' },
      { ...base, id: SIGNER, role: 'client', name: 'Casey Client' }
    )
    files.set(`signing_upload/${SERIES}/${DOC}/document.pdf`, SOURCE)
  }

  it('builds the finished copy with the uploaded builder, from the checked owner-signed copy, and never renders HTML', async () => {
    seed()

    const result = await finaliseSigningDocument(DOC)

    expect(state.finalBuild).toHaveBeenCalledTimes(1)
    const input = state.finalBuild.mock.calls[0][0] as { document: SigningDocumentRow; parties: SigningPartyRow[]; source: Buffer }
    expect(input.document.id).toBe(DOC)
    expect(input.parties.map((party) => party.id).sort()).toEqual([OWNER_PARTY, SIGNER].sort())
    expect(input.source.equals(SOURCE)).toBe(true)
    // The ordinary path's second render and record page are not used for this kind.
    expect(state.generatePdf).not.toHaveBeenCalled()
    expect(files.get(`signing_upload/${SERIES}/${DOC}/signed.pdf`)?.equals(FINAL)).toBe(true)
    expect(result.final_sha256).toBe(sha256Hex(FINAL))
  })

  it('sends the copies through the uploaded copies code and the old signed-copy emails are not sent', async () => {
    seed()

    await finaliseSigningDocument(DOC)

    expect(state.copies).toHaveBeenCalledTimes(1)
    expect(state.copies.mock.calls[0][0]).toMatchObject({ document: expect.objectContaining({ id: DOC }) })
    expect(state.sendEmail).not.toHaveBeenCalled()
    expect(state.hook).toHaveBeenCalledTimes(1)
  })

  it('does not finish a document whose build fails, and says why', async () => {
    seed()
    state.finalBuild = vi.fn(async () => {
      throw new Error('The uploaded document final build is not built yet')
    })

    await expect(finaliseSigningDocument(DOC)).rejects.toThrow('not built yet')

    expect(files.has(`signing_upload/${SERIES}/${DOC}/signed.pdf`)).toBe(false)
    expect(db.rows('signing_documents')[0].final_pdf_path).toBeNull()
  })
})
