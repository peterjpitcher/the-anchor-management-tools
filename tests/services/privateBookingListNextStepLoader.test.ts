import { describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { attentionIdsSoonestFirst, loadListNextSteps } from '@/services/private-bookings/next-step'

const TODAY = '2026-12-05'
const DINING = { id: 'space-dining', name: 'The Dining Room', capacity_seated: 26, capacity_standing: 50, blocks_all_spaces: false, active: true, display_order: 1 }

function booking(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: 'confirmed',
    event_date: '2027-01-20',
    start_time: '19:00:00',
    end_time: '23:00:00',
    end_time_next_day: false,
    guest_count: 20,
    layout: null,
    hold_expiry: null,
    deposit_amount: 0,
    balance_due_date: null,
    discount_type: null,
    discount_amount: null,
    invoice_id: null,
    contract_terms: null,
    contract_version: null,
    contract_sent_at: '2026-11-20T10:00:00Z',
    contract_accepted_at: '2026-11-21T10:00:00Z',
    deposit_paid_date: null,
    deposit_confirmed_at: null,
    deposit_waived: false,
    risk_status: 'normal',
    date_tbd: false,
    internal_notes: null,
    refund_due_amount: null,
    refund_due_by: null,
    ...overrides,
  }
}

function seed() {
  return createFakeSupabase({
    private_bookings: [
      booking('live-no-room'),
      booking('live-fine'),
      booking('cancelled-owes', { status: 'cancelled', refund_due_amount: 40, refund_due_by: '2026-12-10', event_date: '2026-06-01' }),
      booking('cancelled-part-paid', { status: 'cancelled', refund_due_amount: 40, event_date: '2026-06-02' }),
      booking('cancelled-settled', { status: 'cancelled', refund_due_amount: 40, event_date: '2026-06-03' }),
      booking('cancelled-nothing', { status: 'cancelled', refund_due_amount: 0, event_date: '2026-06-04' }),
    ],
    private_booking_items: [
      { id: 'i1', booking_id: 'live-fine', item_type: 'space', space_id: DINING.id },
      { id: 'i2', booking_id: 'cancelled-owes', item_type: 'space', space_id: DINING.id },
    ],
    private_booking_audit: [],
    venue_spaces: [DINING],
    payment_refunds: [
      { id: 'r1', source_type: 'private_booking', source_id: 'cancelled-part-paid', status: 'completed', amount: 10 },
      { id: 'r2', source_type: 'private_booking', source_id: 'cancelled-settled', status: 'completed', amount: 40 },
      { id: 'r3', source_type: 'private_booking', source_id: 'cancelled-owes', status: 'failed', amount: 40 },
    ],
  })
}

describe('the list loader and cancelled bookings that still owe a refund', () => {
  it('gives a cancelled booking with a refund owed the "Process the refund" step, less refunds already made', async () => {
    const loaded = await loadListNextSteps({ todayIso: TODAY, db: seed() as never })
    expect(loaded.steps.get('cancelled-owes')).toMatchObject({ key: 'refund_owed', headline: 'Process the refund', waitingOn: 'staff' })
    expect(loaded.steps.get('cancelled-owes')?.detail).toContain('£40.00')
    expect(loaded.steps.get('cancelled-part-paid')?.detail).toContain('£30.00')
  })

  it('leaves out a cancelled booking with nothing owed, and one whose refunds are all made, from needs attention', async () => {
    const loaded = await loadListNextSteps({ todayIso: TODAY, db: seed() as never })
    expect(loaded.steps.has('cancelled-nothing')).toBe(false)
    expect(loaded.steps.get('cancelled-settled')?.waitingOn).toBe('nobody')
    const ids = attentionIdsSoonestFirst(
      Array.from(loaded.steps, ([id, next]) => ({ id, eventDate: loaded.eventDates.get(id) ?? null, next })),
    )
    expect(ids).toEqual(['cancelled-owes', 'cancelled-part-paid', 'live-no-room'])
  })

  it('reads the bookings once and the refunds once, however many are cancelled', async () => {
    const db = seed()
    const from = vi.spyOn(db, 'from')
    await loadListNextSteps({ todayIso: TODAY, db: db as never })
    const tables = from.mock.calls.map(([table]) => table)
    expect(tables.filter((table) => table === 'payment_refunds')).toHaveLength(1)
    // The candidate read, then the readiness facts read.
    expect(tables.filter((table) => table === 'private_bookings')).toHaveLength(2)
  })
})

describe('the list loader and how far back it looks', () => {
  function seedOld() {
    return createFakeSupabase({
      private_bookings: [
        booking('confirmed-2025', { event_date: '2025-07-19' }),
        booking('draft-2025', { status: 'draft', event_date: '2025-07-19' }),
        booking('draft-no-date', { status: 'draft', event_date: null, date_tbd: true, contract_sent_at: null, contract_accepted_at: null }),
        booking('completed-2025', { status: 'completed', event_date: '2025-07-19' }),
      ],
      private_booking_items: [{ id: 'i1', booking_id: 'confirmed-2025', item_type: 'space', space_id: DINING.id }],
      private_booking_audit: [],
      venue_spaces: [DINING],
      payment_refunds: [],
    })
  }

  it('keeps a confirmed booking that was never closed out, however old', async () => {
    const loaded = await loadListNextSteps({ todayIso: TODAY, db: seedOld() as never })
    expect(loaded.steps.get('confirmed-2025')).toMatchObject({ key: 'close_out', waitingOn: 'staff' })
  })

  it('keeps a draft with no date yet, and drops a draft more than a year old and anything completed', async () => {
    const loaded = await loadListNextSteps({ todayIso: TODAY, db: seedOld() as never })
    expect(loaded.steps.has('draft-no-date')).toBe(true)
    expect(loaded.steps.has('draft-2025')).toBe(false)
    expect(loaded.steps.has('completed-2025')).toBe(false)
  })
})
