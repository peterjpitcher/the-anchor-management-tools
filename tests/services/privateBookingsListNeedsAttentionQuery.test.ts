import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * The "Needs attention" view of the private bookings list: only bookings waiting on staff or a
 * manager, soonest event first, with the total across every page.
 */

const state = vi.hoisted(() => ({ db: null as any, loaded: null as any, fail: false }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => state.db) }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('@/services/private-bookings/next-step', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/next-step')>('@/services/private-bookings/next-step')
  return {
    ...actual,
    // A plain async function: a rejecting vi.fn fails the test even when the caller catches it.
    loadListNextSteps: async () => {
      if (state.fail) throw new Error('read failed')
      return state.loaded
    },
  }
})

import { fetchPrivateBookings } from '@/services/private-bookings/queries'

function step(waitingOn: string) {
  return { key: 'k', headline: `Headline ${waitingOn}`, detail: null, waitingOn, action: null, blockers: [] }
}

function row(id: string, eventDate: string) {
  return { id, status: 'draft', customer_name: id, event_date: eventDate, start_time: '19:00:00', gross_total: 100 }
}

describe('the needs attention view of the private bookings list', () => {
  beforeEach(() => {
    state.fail = false
    const rows = [
      row('a-staff', '2099-03-02'),
      row('b-customer', '2099-03-01'),
      row('c-manager', '2099-03-01'),
      row('d-nobody', '2099-03-03'),
      row('e-staff', '2099-03-05'),
      { ...row('f-cancelled-owes', '2026-06-01'), status: 'cancelled' },
      { ...row('g-cancelled-nothing', '2026-06-02'), status: 'cancelled' },
    ]
    state.db = createFakeSupabase({
      private_bookings_with_details: rows,
      private_bookings: rows,
      private_booking_items: [],
      private_booking_payments: [],
      private_booking_invoices: [],
      private_booking_audit: [],
      venue_spaces: [],
    })
    state.loaded = {
      steps: new Map([
        ['a-staff', step('staff')],
        ['b-customer', step('customer')],
        ['c-manager', step('manager')],
        ['d-nobody', step('nobody')],
        ['e-staff', step('staff')],
        ['f-cancelled-owes', { ...step('staff'), key: 'refund_owed', headline: 'Process the refund' }],
        ['g-cancelled-nothing', { ...step('nobody'), key: 'cancelled', headline: 'Nothing to do' }],
      ]),
      facts: new Map(),
      rooms: [],
      eventDates: new Map([
        ['a-staff', '2099-03-02'],
        ['b-customer', '2099-03-01'],
        ['c-manager', '2099-03-01'],
        ['d-nobody', '2099-03-03'],
        ['e-staff', '2099-03-05'],
        ['f-cancelled-owes', '2026-06-01'],
        ['g-cancelled-nothing', '2026-06-02'],
      ]),
    }
  })

  it('lists only staff and manager rows, soonest first, and counts them all', async () => {
    const result = await fetchPrivateBookings({ needsAttention: true, pageSize: 20 })
    expect(result.data.map((r) => r.id).sort()).toEqual(['a-staff', 'c-manager', 'e-staff', 'f-cancelled-owes'])
    expect(result.totalCount).toBe(4)
    expect(result.attentionCount).toBe(4)
  })

  it('includes a cancelled booking that still owes a refund, with its headline, and not one with nothing owed', async () => {
    const result = await fetchPrivateBookings({ needsAttention: true, pageSize: 20 })
    const ids = result.data.map((r) => r.id)
    expect(ids).toContain('f-cancelled-owes')
    expect(ids).not.toContain('g-cancelled-nothing')
    expect(result.data.find((r) => r.id === 'f-cancelled-owes')?.next_step).toMatchObject({ headline: 'Process the refund', waitingOn: 'staff' })
  })

  it('counts the cancelled booking owing a refund in the chip total on the ordinary list too', async () => {
    const result = await fetchPrivateBookings({ status: 'all', dateFilter: 'all' })
    expect(result.attentionCount).toBe(4)
  })

  it('keeps the total across pages while a page shows part of it', async () => {
    const result = await fetchPrivateBookings({ needsAttention: true, pageSize: 2, page: 2 })
    expect(result.data).toHaveLength(2)
    expect(result.totalCount).toBe(4)
    expect(result.attentionCount).toBe(4)
  })

  it('returns an empty list when nothing needs attention', async () => {
    state.loaded.steps = new Map([['b-customer', step('customer')]])
    const result = await fetchPrivateBookings({ needsAttention: true })
    expect(result).toEqual({ data: [], totalCount: 0, attentionCount: 0 })
  })

  it('says so, rather than showing an empty list, when the next steps cannot be worked out', async () => {
    state.fail = true
    await expect(fetchPrivateBookings({ needsAttention: true })).rejects.toThrow(/Could not work out which bookings need attention/)
  })

  it('still lists the page, with no count, when the next steps fail outside the attention view', async () => {
    state.fail = true
    const result = await fetchPrivateBookings({ status: 'all', dateFilter: 'all' })
    expect(result.data).toHaveLength(7)
    expect(result.attentionCount).toBeNull()
  })

  it('the active list is draft and confirmed bookings only, so cancelled hires stay out', async () => {
    const result = await fetchPrivateBookings({ status: 'active', dateFilter: 'all', pageSize: 20 })
    expect(result.data.map((r) => r.id).sort()).toEqual(['a-staff', 'b-customer', 'c-manager', 'd-nobody', 'e-staff'])
  })

  /** The sort the list query asks for, read off the query builder. */
  async function sortFor(options: Parameters<typeof fetchPrivateBookings>[0]) {
    const calls: Array<{ column: string; ascending: boolean }> = []
    const realFrom = state.db.from.bind(state.db)
    state.db.from = (table: string) => {
      const builder = realFrom(table)
      if (table !== 'private_bookings_with_details') return builder
      const realOrder = builder.order.bind(builder)
      builder.order = (column: string, opts?: { ascending?: boolean }) => {
        calls.push({ column, ascending: opts?.ascending !== false })
        return realOrder(column, opts)
      }
      return builder
    }
    await fetchPrivateBookings(options)
    state.db.from = realFrom
    return calls
  }

  it('runs the active list soonest first, and looks back most recent first', async () => {
    expect((await sortFor({ status: 'active', dateFilter: 'all' }))[0]).toEqual({ column: 'event_date', ascending: true })
    for (const options of [
      { status: 'cancelled' as const, dateFilter: 'all' as const },
      { status: 'completed' as const, dateFilter: 'all' as const },
      { status: 'all' as const, dateFilter: 'all' as const },
      { status: 'confirmed' as const, dateFilter: 'past' as const },
    ]) {
      expect((await sortFor(options))[0]).toEqual({ column: 'event_date', ascending: false })
    }
  })
})
