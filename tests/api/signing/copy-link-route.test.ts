// @vitest-environment node
import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  throttle: vi.fn(),
  alert: vi.fn(),
  download: vi.fn(),
}))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/guest/token-throttle', () => ({ checkGuestTokenThrottle: mocks.throttle }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { GET } from '@/app/api/signing/copy/[token]/route'
import { signCopyLink } from '@/lib/signing/uploads/copy-link'

const DOC = '99999999-9999-4999-8999-999999999999'
const ALICE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BOB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const GHOST = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const PDF = Buffer.from('%PDF-1.7 the finished copy, fifty or so bytes long, give or take')
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

let db: FakeDb

function seed(overrides: { document?: Record<string, unknown>; alice?: Record<string, unknown> } = {}): void {
  db = createFakeDb({
    signing_documents: [{
      id: DOC, kind: 'uploaded_document', title: 'Supply Agreement 2027', status: 'completed',
      final_pdf_path: 'signing_upload/series/doc/signed.pdf', final_sha256: sha(PDF), ...overrides.document,
    }],
    signing_parties: [
      { id: ALICE, document_id: DOC, role: 'client', status: 'signed', ...overrides.alice },
      { id: BOB, document_id: DOC, role: 'supplier', status: 'pending' },
    ],
    signing_events: [],
  })
  mocks.client = {
    ...db.client,
    storage: { from: () => ({ download: mocks.download }) },
  }
}

function call(token: string): Promise<Response> {
  return GET(new NextRequest(`https://management.example.test/api/signing/copy/${token}`, { headers: { 'x-forwarded-for': '203.0.113.9', 'user-agent': 'TestAgent' } }), {
    params: Promise.resolve({ token }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.CRON_SECRET = 'a-long-test-secret-for-the-copy-link'
  mocks.throttle.mockResolvedValue({ allowed: true, retryAfterSeconds: 0, remaining: 5 })
  mocks.alert.mockResolvedValue(undefined)
  mocks.download.mockImplementation(async () => ({ data: new Blob([new Uint8Array(PDF)]), error: null }))
  seed()
})

describe('GET /api/signing/copy/[token]', () => {
  it('streams the finished PDF to the person the link names and writes a downloaded event', async () => {
    const response = await call(signCopyLink(ALICE))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(response.headers.get('Content-Disposition')).toContain('attachment')
    expect(Buffer.from(await response.arrayBuffer()).equals(PDF)).toBe(true)
    // Streamed: a plain body would be capped, so there is no Content-Length.
    expect(response.headers.get('Content-Length')).toBeNull()
    const events = db.rows('signing_events')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ document_id: DOC, party_id: ALICE, event: 'downloaded', ip: '203.0.113.9', meta: { signed: true, via: 'copy_link' } })
  })

  it('is throttled before anything else is read', async () => {
    mocks.throttle.mockResolvedValue({ allowed: false, retryAfterSeconds: 120, remaining: 0 })
    const response = await call(signCopyLink(ALICE))
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('120')
    expect(mocks.download).not.toHaveBeenCalled()
    expect(db.rows('signing_events')).toHaveLength(0)
  })

  describe('every refusal gives the same plain 404, so the page never says which link was real', () => {
    async function refusal(token: string): Promise<{ status: number; body: string }> {
      const response = await call(token)
      return { status: response.status, body: await response.text() }
    }

    /** Changes a character in the middle of the signature to one that is certainly different, so it never stays valid by chance. */
    function tamper(signature: string): string {
      const at = Math.floor(signature.length / 2)
      return `${signature.slice(0, at)}${signature[at] === 'A' ? 'B' : 'A'}${signature.slice(at + 1)}`
    }

    it('an unknown, tampered, expired or made-up link', async () => {
      const good = signCopyLink(ALICE)
      const [id, expiry, signature] = good.split('.')
      const expired = signCopyLink(ALICE, new Date('2026-01-01T00:00:00.000Z'))
      const results = await Promise.all([
        refusal('not-a-token'),
        refusal(`${id}.${expiry}.${tamper(signature)}`),
        refusal(`${BOB}.${expiry}.${signature}`),
        refusal(expired),
        refusal(signCopyLink(GHOST)),
      ])
      for (const result of results) expect(result).toEqual(results[0])
      expect(results[0].status).toBe(404)
      expect(results[0].body).toBe('This link is not valid or has expired.')
      expect(mocks.download).not.toHaveBeenCalled()
    })

    it('a person who has not signed', async () => {
      const result = await refusal(signCopyLink(BOB))
      expect(result).toEqual({ status: 404, body: 'This link is not valid or has expired.' })
    })

    it('a document that is not finished, voided, expired or of another kind', async () => {
      for (const document of [{ status: 'part_signed' }, { status: 'voided' }, { status: 'expired' }, { final_pdf_path: null }, { kind: 'employment_agreement' }]) {
        seed({ document })
        expect(await refusal(signCopyLink(ALICE))).toEqual({ status: 404, body: 'This link is not valid or has expired.' })
      }
      expect(mocks.download).not.toHaveBeenCalled()
    })
  })

  it('still serves a copy whose version was later replaced by a newer signed one', async () => {
    seed({ document: { status: 'superseded' } })
    expect((await call(signCopyLink(ALICE))).status).toBe(200)
  })

  it('a failing storage read is a visible error and an alert, never a partial file', async () => {
    mocks.download.mockResolvedValue({ data: null, error: { message: 'storage down' } })
    const response = await call(signCopyLink(ALICE))
    expect(response.status).toBe(500)
    expect(await response.text()).toContain('could not be prepared')
    expect(mocks.alert).toHaveBeenCalled()
    expect(db.rows('signing_events')).toHaveLength(0)
  })

  it('a file that does not match its fingerprint is not served', async () => {
    seed({ document: { final_sha256: 'f'.repeat(64) } })
    const response = await call(signCopyLink(ALICE))
    expect(response.status).toBe(500)
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('a failing database read is a visible error and an alert', async () => {
    db.failNext({ table: 'signing_parties', operation: 'select', message: 'database down' })
    const response = await call(signCopyLink(ALICE))
    expect(response.status).toBe(500)
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('serves the copy even if the trail line cannot be written, and raises it', async () => {
    db.failNext({ table: 'signing_events', operation: 'insert', message: 'database down' })
    const response = await call(signCopyLink(ALICE))
    expect(response.status).toBe(200)
    expect(mocks.alert).toHaveBeenCalled()
  })

  it('with no CRON_SECRET it fails closed with an alert, not an open door', async () => {
    const token = signCopyLink(ALICE)
    delete process.env.CRON_SECRET
    const response = await call(token)
    expect(response.status).toBe(500)
    expect(mocks.download).not.toHaveBeenCalled()
  })
})
