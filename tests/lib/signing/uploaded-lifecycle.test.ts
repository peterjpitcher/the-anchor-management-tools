// @vitest-environment node
// Server code: the real service, with the outside world replaced.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const state = vi.hoisted(() => ({
  client: null as unknown,
  sendEmail: vi.fn(),
  alert: vi.fn(),
}))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.client }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: (...args: unknown[]) => state.sendEmail(...args), resolveEmailProvider: () => 'resend' }))
vi.mock('@/lib/email/invoice-sender', () => ({ invoiceEmailRouting: () => ({}) }))
vi.mock('@/lib/pdf-generator', () => ({ generatePDFFromHTML: vi.fn(), createPdfBrowser: vi.fn(), closePdfBrowser: vi.fn() }))
vi.mock('@/lib/signing/subject-state', () => ({ findSubjectClosure: vi.fn(async () => null) }))
vi.mock('@/lib/signing/subjects', () => ({ describeSigningSubject: async () => ({ label: 'Supply Agreement', path: '/documents-to-sign/series/series-1' }) }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: (...args: unknown[]) => state.alert(...args) }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@/lib/signing/completion-hooks', () => ({ runCompletionHook: vi.fn(), runDeclineHook: vi.fn(async () => undefined) }))

import { declineSigningParty, resolveSigningPartyState, type SigningPartyContext } from '@/lib/signing/service'
import type { SigningDocumentRow, SigningPartyRow } from '@/lib/signing/types'

const DOC = 'doc-upload'
const EVIDENCE = { ip: '203.0.113.9', userAgent: 'test-agent', city: 'Staines', region: 'ENG', country: 'GB' }

let db: FakeDb

const document = (changes: Partial<SigningDocumentRow> = {}): SigningDocumentRow =>
  ({
    id: DOC, kind: 'uploaded_document', brand: 'guest', title: 'Supply Agreement', status: 'part_signed',
    expires_at: '2027-01-03T10:00:00.000Z', created_by: 'user-1', subject_type: 'signing_upload', subject_id: 'series-1', ...changes,
  }) as SigningDocumentRow

const party = (id: string, changes: Partial<SigningPartyRow> = {}): SigningPartyRow =>
  ({ id, document_id: DOC, role: 'client', name: id === 'alice' ? 'Alice Client' : 'Bob Supplier', status: 'pending', token_expires_at: '2027-01-03T10:00:00.000Z', identity_check: 'none', ...changes }) as SigningPartyRow

beforeEach(() => {
  vi.clearAllMocks()
  state.sendEmail.mockResolvedValue({ success: true })
  state.alert.mockResolvedValue(undefined)
  db = createFakeDb({
    signing_documents: [document() as unknown as Record<string, unknown>],
    signing_parties: [party('alice'), party('bob')] as unknown as Array<Record<string, unknown>>,
  })
  db.onRpc((name, args) => {
    if (name !== 'signing_record_decline') throw new Error(`unexpected rpc ${name}`)
    db.rows('signing_parties').find((row) => row.id === args.p_party_id)!.status = 'declined'
    db.rows('signing_documents')[0].status = 'declined'
    return { data: { ok: true, document_id: DOC, document_status: 'declined' }, error: null }
  })
  state.client = {
    ...db.client,
    auth: { admin: { getUserById: async () => ({ data: { user: { email: 'owner@example.test' } }, error: null }) } },
  }
})

describe('an uploaded document when one of several signers declines', () => {
  it('voids the other signers links and tells the owner the reason', async () => {
    const aliceContext: SigningPartyContext = { party: party('alice'), document: document() } as SigningPartyContext
    const bobBefore: SigningPartyContext = { party: party('bob'), document: document() } as SigningPartyContext
    expect(resolveSigningPartyState(bobBefore, 'link', new Date('2026-12-04T10:00:00.000Z'))).toBe('ready')

    const result = await declineSigningParty({ context: aliceContext, reason: 'The price is wrong.', evidence: EVIDENCE })
    expect(result).toMatchObject({ ok: true })

    const bobAfter: SigningPartyContext = {
      party: party('bob'),
      document: document({ status: db.rows('signing_documents')[0].status as SigningDocumentRow['status'] }),
    } as SigningPartyContext
    expect(resolveSigningPartyState(bobAfter, 'link', new Date('2026-12-04T10:00:00.000Z'))).toBe('document_declined')

    const notice = state.sendEmail.mock.calls[0][0] as { to: string; subject: string; text: string }
    expect(notice.to).toBe('owner@example.test')
    expect(notice.subject).toBe('Declined: Supply Agreement (Supply Agreement)')
    expect(notice.text).toContain('Alice Client declined')
    expect(notice.text).toContain('The price is wrong.')
    expect(state.alert).not.toHaveBeenCalled()
  })
})
