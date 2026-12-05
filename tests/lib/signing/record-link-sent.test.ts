// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

/**
 * A caller that sends the signing link in its own email (Confirm Deposit) records the send
 * afterwards. That email can go to a different address from the one the request was made with:
 * the booking's contact address is unusable, so it went to the customer's own. Reminders and the
 * completed copy read the signer's address, so it has to follow the link.
 */

const state = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.client }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { recordSigningLinkSent } from '@/lib/signing/service'

let db: FakeDb

function seed(party: Record<string, unknown>): void {
  db = createFakeDb({
    signing_documents: [{ id: 'doc-1', status: 'sent' }],
    signing_parties: [{ id: 'party-1', document_id: 'doc-1', status: 'pending', email: 'old@example.com', ...party }],
    signing_events: [],
  })
  state.client = db.client
}

describe('recordSigningLinkSent', () => {
  beforeEach(() => seed({}))

  it('writes the sent line and moves a waiting signer to the address the link went to', async () => {
    await recordSigningLinkSent({ documentId: 'doc-1', partyId: 'party-1', to: 'customer@example.com', userId: 'user-1' })

    expect(db.rows('signing_events')).toHaveLength(1)
    expect(db.rows('signing_events')[0]).toMatchObject({ event: 'sent', party_id: 'party-1' })
    expect(db.rows('signing_parties')[0].email).toBe('customer@example.com')
  })

  it('leaves the address alone when the link went where the request said', async () => {
    await recordSigningLinkSent({ documentId: 'doc-1', partyId: 'party-1', to: 'old@example.com', userId: 'user-1' })

    expect(db.rows('signing_parties')[0].email).toBe('old@example.com')
    expect(db.rows('signing_events')).toHaveLength(1)
  })

  it('never edits a signer who has already signed', async () => {
    seed({ status: 'signed' })

    await recordSigningLinkSent({ documentId: 'doc-1', partyId: 'party-1', to: 'customer@example.com', userId: 'user-1' })

    expect(db.rows('signing_parties')[0].email).toBe('old@example.com')
  })
})
