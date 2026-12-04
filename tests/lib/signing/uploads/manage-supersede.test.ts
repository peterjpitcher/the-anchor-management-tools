// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../../helpers/fakeSupabaseDb'

const state = vi.hoisted(() => ({ client: null as unknown, hook: vi.fn(async () => undefined) }))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.client }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn() }))
vi.mock('@/lib/signing/completion-hooks', () => ({
  runCompletionHook: (...args: unknown[]) => state.hook(...(args as [])),
  runDeclineHook: vi.fn(),
}))

import { finaliseSigningDocument } from '@/lib/signing/service'

const SERIES = '44444444-4444-4444-8444-444444444444'

function doc(id: string, version: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: 'uploaded_document',
    mode: 'sign',
    brand: 'staff',
    title: 'Services agreement',
    subject_type: 'signing_upload',
    subject_id: SERIES,
    series_key: 'uploaded_document',
    version,
    status: 'completed',
    source_pdf_path: `signing_upload/${SERIES}/${id}/document.pdf`,
    final_pdf_path: `signing_upload/${SERIES}/${id}/signed.pdf`,
    final_sha256: 'x',
    // The finished copy was made and sent already: this run only does the record step.
    copies_sent_at: '2026-12-06T10:00:00.000Z',
    completion_applied_at: null,
    completed_at: '2026-12-06T10:00:00.000Z',
    context: {},
    ...over,
  }
}

let db: FakeDb

beforeEach(() => {
  vi.clearAllMocks()
  db = createFakeDb({
    signing_documents: [doc('v1', 1, { completion_applied_at: '2026-12-01T10:00:00.000Z' }), doc('v2', 2)],
    signing_parties: [],
    signing_events: [],
  })
  state.client = db.client
})

describe('a new version of an uploaded document (through finaliseSigningDocument)', () => {
  it('marks the earlier signed version as replaced once the newer one is signed, and records it on the trail', async () => {
    await finaliseSigningDocument('v2')
    const rows = db.rows('signing_documents')
    expect(rows.find((row) => row.id === 'v1')?.status).toBe('superseded')
    expect(rows.find((row) => row.id === 'v2')?.status).toBe('completed')
    expect(db.rows('signing_events')).toEqual([expect.objectContaining({ document_id: 'v1', event: 'superseded', meta: { superseded_by: 'v2' } })])
  })

  it('leaves the earlier version in force while the newer one is still unsigned', async () => {
    db = createFakeDb({
      signing_documents: [doc('v1', 1, { completion_applied_at: '2026-12-01T10:00:00.000Z' }), doc('v2', 2, { status: 'part_signed' })],
      signing_parties: [],
      signing_events: [],
    })
    state.client = db.client
    await expect(finaliseSigningDocument('v2')).rejects.toThrow()
    expect(db.rows('signing_documents').find((row) => row.id === 'v1')?.status).toBe('completed')
  })
})
