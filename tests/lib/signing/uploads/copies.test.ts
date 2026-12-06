// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  alert: vi.fn(),
  provider: 'resend' as 'resend' | 'graph',
}))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
// The real provider helper, with the configured provider under the test's control. A pin wins.
vi.mock('@/lib/email/emailService', () => ({
  sendEmail: mocks.sendEmail,
  resolveEmailProvider: (pin?: 'graph' | 'resend') => pin ?? mocks.provider,
}))

import { verifyCopyLink } from '@/lib/signing/uploads/copy-link'
import { sendUploadedCopies } from '@/lib/signing/uploads/copies'
import { ATTACH_LIMIT_BYTES } from '@/lib/signing/uploads/limits'
import type { AdminClient } from '@/lib/signing/internal'
import type { SigningDocumentRow } from '@/lib/signing/types'

const MB = 1024 * 1024
const DOC = '99999999-9999-4999-8999-999999999999'
const OWNER_PARTY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SIGNER_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SIGNER_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OWNER_USER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const FINAL_PATH = `signing_upload/series/${DOC}/signed.pdf`

let db: FakeDb
let pdf: Buffer
let ownerLookup: () => Promise<{ data: { user: { email: string | null } | null } | null; error: { message: string } | null }>
let downloads: string[]

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function document(overrides: Partial<SigningDocumentRow> = {}): SigningDocumentRow {
  return {
    id: DOC,
    kind: 'uploaded_document',
    mode: 'sign',
    brand: 'guest',
    title: 'Supply Agreement 2027',
    summary: null,
    subject_type: 'signing_upload',
    subject_id: 'series-1',
    series_key: 'uploaded_document',
    version: 1,
    template_id: null,
    template_version: null,
    context: {
      upload: {
        draft_id: 'draft-1', message: null, sender_name: 'Pat Owner', original_sha256: 'o'.repeat(64),
        uploaded_sha256: 'u'.repeat(64), page_count: 3, owner_party_id: OWNER_PARTY,
      },
    },
    status: 'completed',
    source_pdf_path: 'x',
    source_sha256: 's'.repeat(64),
    final_pdf_path: FINAL_PATH,
    final_sha256: sha(pdf),
    supersedes_id: null,
    expires_at: '2027-01-03T10:00:00.000Z',
    sent_at: '2026-12-04T10:00:00.000Z',
    completed_at: '2026-12-04T11:00:00.000Z',
    completion_applied_at: null,
    copies_sent_at: '2026-12-04T11:00:01.000Z',
    voided_at: null,
    voided_by: null,
    void_reason: null,
    created_by: OWNER_USER,
    created_at: '2026-12-04T10:00:00.000Z',
    updated_at: '2026-12-04T10:00:00.000Z',
    ...overrides,
  }
}

const party = (id: string, extra: Record<string, unknown>): Record<string, unknown> => ({
  id, document_id: DOC, status: 'signed', customer_id: null, created_at: '2026-12-04T10:00:00.000Z', ...extra,
})

function seed(parties?: Record<string, unknown>[]): void {
  db = createFakeDb({
    signing_parties: parties ?? [
      party(OWNER_PARTY, { role: 'company', name: 'Pat Owner', email: null }),
      party(SIGNER_A, { role: 'client', name: 'Alice Client', email: 'alice@example.test' }),
      party(SIGNER_B, { role: 'supplier', name: 'Bob Supplier', email: 'bob@example.test' }),
    ],
    signing_events: [],
  })
}

function admin(): AdminClient {
  return {
    ...db.client,
    storage: {
      from: () => ({
        download: async (path: string) => {
          downloads.push(path)
          return { data: new Blob([new Uint8Array(pdf)]), error: null }
        },
      }),
    },
    auth: { admin: { getUserById: () => ownerLookup() } },
  } as unknown as AdminClient
}

function marks(): Array<{ what: string; partyId: unknown; meta: Record<string, unknown> }> {
  return db.rows('signing_events').map((row) => ({
    what: (row.meta as { what: string }).what,
    partyId: row.party_id,
    meta: row.meta as Record<string, unknown>,
  }))
}

const sentTo = (): string[] => mocks.sendEmail.mock.calls.map((call) => (call[0] as { to: string }).to)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.provider = 'resend'
  mocks.sendEmail.mockResolvedValue({ success: true })
  mocks.alert.mockResolvedValue(undefined)
  process.env.CRON_SECRET = 'a-long-test-secret-for-the-copy-link'
  delete process.env.INVOICE_EMAIL_PROVIDER
  downloads = []
  pdf = Buffer.from('%PDF-1.7 small finished copy')
  ownerLookup = async () => ({ data: { user: { email: 'owner@example.test' } }, error: null })
  seed()
})
afterEach(() => {
  delete process.env.INVOICE_EMAIL_PROVIDER
})

describe('sendUploadedCopies', () => {
  it('attaches the finished PDF for each outside signer and for the owner, and records each delivery', async () => {
    const failures = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(failures).toEqual([])
    expect(sentTo()).toEqual(['alice@example.test', 'bob@example.test', 'owner@example.test'])
    for (const call of mocks.sendEmail.mock.calls) {
      const options = call[0] as { attachments: Array<{ content: Buffer; contentType: string }>; subject: string }
      expect(options.attachments).toHaveLength(1)
      expect(options.attachments[0].content.equals(pdf)).toBe(true)
      expect(options.attachments[0].contentType).toBe('application/pdf')
    }
    expect(marks().filter((mark) => mark.what === 'signed_copy').map((mark) => mark.partyId)).toEqual([SIGNER_A, SIGNER_B])
    expect(marks().find((mark) => mark.what === 'owner_copy')?.partyId).toBe(OWNER_PARTY)
    expect(marks().find((mark) => mark.what === 'owner_copy')?.meta).toMatchObject({ to: 'owner@example.test', via: 'attachment' })
  })

  it('does not send the old sender notice, and marks it so it is never sent later', async () => {
    await sendUploadedCopies({ admin: admin(), document: document() })
    expect(marks().filter((mark) => mark.what === 'sender_notice')).toHaveLength(1)
    expect(mocks.sendEmail.mock.calls.every((call) => (call[0] as { commType: string }).commType !== 'signing_staff_notice')).toBe(true)
  })

  it('the owner is never sent a signer copy: the business party is skipped', async () => {
    await sendUploadedCopies({ admin: admin(), document: document() })
    const ownerCalls = mocks.sendEmail.mock.calls.filter((call) => (call[0] as { to: string }).to === 'owner@example.test')
    expect(ownerCalls).toHaveLength(1)
    expect((ownerCalls[0][0] as { subject: string }).subject).toBe('Signed by everyone: Supply Agreement 2027')
  })

  it('sends signers the document brand: an Anchor document says nothing of Orange Jelly, and the reverse', async () => {
    const signerCalls = () => mocks.sendEmail.mock.calls.filter((call) => (call[0] as { to: string }).to !== 'owner@example.test')
    await sendUploadedCopies({ admin: admin(), document: document({ brand: 'guest' }) })
    expect(signerCalls().length).toBeGreaterThan(0)
    for (const call of signerCalls()) {
      const options = call[0] as { html: string; text: string }
      expect(options.html.replace(/https?:\/\/[^\s"'<>)]+/g, '')).not.toMatch(/orange\s*jelly/i)
      expect(options.text).not.toMatch(/orange\s*jelly/i)
    }
    vi.clearAllMocks()
    mocks.sendEmail.mockResolvedValue({ success: true })
    seed()
    await sendUploadedCopies({ admin: admin(), document: document({ brand: 'staff' }) })
    expect(signerCalls().length).toBeGreaterThan(0)
    for (const call of signerCalls()) {
      const options = call[0] as { html: string; text: string }
      expect(options.html.replace(/https?:\/\/[^\s"'<>)]+/g, '')).not.toMatch(/anchor/i)
    }
  })

  it('the owner copy always uses the staff brand, even for an Anchor document', async () => {
    await sendUploadedCopies({ admin: admin(), document: document({ brand: 'guest' }) })
    const ownerCall = mocks.sendEmail.mock.calls.find((call) => (call[0] as { to: string }).to === 'owner@example.test')
    const options = ownerCall?.[0] as { html: string; text: string }
    expect(options.html.replace(/https?:\/\/[^\s"'<>)]+/g, '')).not.toMatch(/anchor/i)
  })

  describe('the attachment cut-off follows the provider that will carry the email', () => {
    it('Resend: 10 MB is attached, one byte more goes by link', async () => {
      pdf = Buffer.alloc(ATTACH_LIMIT_BYTES.resend)
      await sendUploadedCopies({ admin: admin(), document: document({ final_sha256: sha(pdf) }) })
      expect((mocks.sendEmail.mock.calls[0][0] as { attachments?: unknown[] }).attachments).toHaveLength(1)

      vi.clearAllMocks()
      mocks.sendEmail.mockResolvedValue({ success: true })
      seed()
      pdf = Buffer.alloc(ATTACH_LIMIT_BYTES.resend + 1)
      await sendUploadedCopies({ admin: admin(), document: document({ final_sha256: sha(pdf) }) })
      expect((mocks.sendEmail.mock.calls[0][0] as { attachments?: unknown[] }).attachments).toBeUndefined()
    })

    it('Graph configured: 3 MB is attached, 4 MB goes by link, 4 MB still attaches under Resend', async () => {
      mocks.provider = 'graph'
      pdf = Buffer.alloc(3 * MB)
      await sendUploadedCopies({ admin: admin(), document: document({ final_sha256: sha(pdf) }) })
      expect((mocks.sendEmail.mock.calls[0][0] as { attachments?: unknown[] }).attachments).toHaveLength(1)

      vi.clearAllMocks()
      mocks.sendEmail.mockResolvedValue({ success: true })
      seed()
      pdf = Buffer.alloc(4 * MB)
      await sendUploadedCopies({ admin: admin(), document: document({ final_sha256: sha(pdf) }) })
      expect((mocks.sendEmail.mock.calls[0][0] as { attachments?: unknown[] }).attachments).toBeUndefined()

      vi.clearAllMocks()
      mocks.sendEmail.mockResolvedValue({ success: true })
      seed()
      mocks.provider = 'resend'
      await sendUploadedCopies({ admin: admin(), document: document({ final_sha256: sha(pdf) }) })
      expect((mocks.sendEmail.mock.calls[0][0] as { attachments?: unknown[] }).attachments).toHaveLength(1)
    })

    it('an Orange Jelly document pinned to Graph uses the Graph cut-off even when Resend is configured', async () => {
      process.env.INVOICE_EMAIL_PROVIDER = 'graph'
      mocks.provider = 'resend'
      pdf = Buffer.alloc(4 * MB)
      await sendUploadedCopies({ admin: admin(), document: document({ brand: 'staff', final_sha256: sha(pdf) }) })
      for (const call of mocks.sendEmail.mock.calls) {
        const options = call[0] as { attachments?: unknown[]; provider?: string }
        expect(options.provider).toBe('graph')
        expect(options.attachments).toBeUndefined()
      }
    })
  })

  it('over the limit: the email carries a link that opens only that person, and the stored copy hides it', async () => {
    pdf = Buffer.alloc(11 * MB)
    await sendUploadedCopies({ admin: admin(), document: document({ final_sha256: sha(pdf) }) })
    const alice = mocks.sendEmail.mock.calls.find((call) => (call[0] as { to: string }).to === 'alice@example.test')![0] as {
      text: string; html: string; logRedactions: string[]; attachments?: unknown
    }
    expect(alice.attachments).toBeUndefined()
    expect(alice.text).toContain('too large to attach')
    const token = alice.logRedactions[0]
    expect(alice.text).toContain(`https://management.example.test/api/signing/copy/${token}`)
    expect(verifyCopyLink(token)?.partyId).toBe(SIGNER_A)
    expect(marks().find((mark) => mark.partyId === SIGNER_A)?.meta).toMatchObject({ via: 'link' })
    const owner = mocks.sendEmail.mock.calls.find((call) => (call[0] as { to: string }).to === 'owner@example.test')![0] as { logRedactions: string[] }
    expect(verifyCopyLink(owner.logRedactions[0])?.partyId).toBe(OWNER_PARTY)
  })

  it('a refused email is classed soon, the others still go, and a literal second run sends only the missing one', async () => {
    mocks.sendEmail.mockImplementation(async (options: { to: string }) =>
      options.to === 'alice@example.test' ? { success: false, error: 'mailbox full' } : { success: true }
    )
    const first = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(first).toEqual([{ name: 'Alice Client', error: 'mailbox full', retry: 'soon' }])
    expect(marks().some((mark) => mark.partyId === SIGNER_A)).toBe(false)
    expect(sentTo()).toEqual(['alice@example.test', 'bob@example.test', 'owner@example.test'])

    vi.clearAllMocks()
    mocks.sendEmail.mockResolvedValue({ success: true })
    const second = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(second).toEqual([])
    expect(sentTo()).toEqual(['alice@example.test'])
    // And a third run sends nothing at all.
    vi.clearAllMocks()
    mocks.sendEmail.mockResolvedValue({ success: true })
    expect(await sendUploadedCopies({ admin: admin(), document: document() })).toEqual([])
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('an uncertain outcome is marked, classed never, and never sent again', async () => {
    mocks.sendEmail.mockImplementation(async (options: { to: string }) =>
      options.to === 'bob@example.test' ? { success: false, uncertain: true, error: 'timed out' } : { success: true }
    )
    const first = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ name: 'Bob Supplier', retry: 'never' })
    expect(first[0].error).toContain('it may have been sent')
    expect(marks().find((mark) => mark.partyId === SIGNER_B)?.meta).toMatchObject({ outcome: 'uncertain' })

    vi.clearAllMocks()
    mocks.sendEmail.mockResolvedValue({ success: true })
    expect(await sendUploadedCopies({ admin: admin(), document: document() })).toEqual([])
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('an email service that throws is treated as uncertain, not as a refusal', async () => {
    mocks.sendEmail.mockImplementation(async (options: { to: string }) => {
      if (options.to === 'alice@example.test') throw new Error('socket hang up')
      return { success: true }
    })
    const failures = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(failures).toHaveLength(1)
    expect(failures[0].retry).toBe('never')
    expect(marks().some((mark) => mark.partyId === SIGNER_A && mark.meta.outcome === 'uncertain')).toBe(true)
  })

  it('email switched off is held, not failed: classed always, nothing marked, sent once it is back on', async () => {
    mocks.sendEmail.mockResolvedValue({ success: false, error: 'Email is switched off', code: 'email_suspended' })
    const first = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(first.map((failure) => failure.retry)).toEqual(['always', 'always', 'always'])
    expect(marks().filter((mark) => mark.what === 'signed_copy' || mark.what === 'owner_copy')).toEqual([])

    vi.clearAllMocks()
    mocks.sendEmail.mockResolvedValue({ success: true })
    expect(await sendUploadedCopies({ admin: admin(), document: document() })).toEqual([])
    expect(sentTo()).toEqual(['alice@example.test', 'bob@example.test', 'owner@example.test'])
  })

  it('a failed owner address lookup raises an alert, still sends the signers, and the owner is tried again alone', async () => {
    ownerLookup = async () => ({ data: null, error: { message: 'auth is down' } })
    const first = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(sentTo()).toEqual(['alice@example.test', 'bob@example.test'])
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ name: 'the member of staff who sent it', retry: 'soon' })
    expect(first[0].error).toContain('auth is down')
    expect(mocks.alert).toHaveBeenCalledTimes(1)
    expect(String(mocks.alert.mock.calls[0][0])).toContain('owner copy')

    ownerLookup = async () => ({ data: { user: { email: 'owner@example.test' } }, error: null })
    vi.clearAllMocks()
    mocks.sendEmail.mockResolvedValue({ success: true })
    expect(await sendUploadedCopies({ admin: admin(), document: document() })).toEqual([])
    expect(sentTo()).toEqual(['owner@example.test'])
  })

  it('an owner with no address on record is reported, not skipped silently', async () => {
    ownerLookup = async () => ({ data: { user: { email: null } }, error: null })
    const failures = await sendUploadedCopies({ admin: admin(), document: document() })
    expect(failures).toHaveLength(1)
    expect(mocks.alert).toHaveBeenCalled()
    expect(sentTo()).toEqual(['alice@example.test', 'bob@example.test'])
  })

  it('a document with nobody recorded as sender still gives the signers their copies and raises the fault', async () => {
    const failures = await sendUploadedCopies({ admin: admin(), document: document({ created_by: null }) })
    expect(sentTo()).toEqual(['alice@example.test', 'bob@example.test'])
    expect(failures).toHaveLength(1)
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('if a delivery cannot be recorded after the email went, it throws so the claim is kept and nobody is sent a second copy', async () => {
    db.failNext({ table: 'signing_events', operation: 'insert', message: 'database down', times: 1 })
    // The first insert is the sender-notice mark (cosmetic, raised, not fatal); the next is Alice's.
    db.failNext({ table: 'signing_events', operation: 'insert', message: 'database down', times: 1 })
    await expect(sendUploadedCopies({ admin: admin(), document: document() })).rejects.toThrow(/could not be recorded/)
    // Bob and the owner were not sent anything after the failed record.
    expect(sentTo()).toEqual(['alice@example.test'])
  })

  it('a finished file that does not match its fingerprint is never sent', async () => {
    await expect(
      sendUploadedCopies({ admin: admin(), document: document({ final_sha256: 'f'.repeat(64) }) })
    ).rejects.toThrow(/fingerprint/)
    expect(mocks.sendEmail).not.toHaveBeenCalled()
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('a document that is not finished has no copy to send', async () => {
    await expect(sendUploadedCopies({ admin: admin(), document: document({ final_pdf_path: null }) })).rejects.toThrow()
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('a person with no email address is skipped, not failed', async () => {
    seed([
      party(OWNER_PARTY, { role: 'company', name: 'Pat Owner', email: null }),
      party(SIGNER_A, { role: 'client', name: 'Alice Client', email: null }),
    ])
    expect(await sendUploadedCopies({ admin: admin(), document: document() })).toEqual([])
    expect(sentTo()).toEqual(['owner@example.test'])
  })
})
