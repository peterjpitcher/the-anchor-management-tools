import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * The one rule for "can this draft private hire be confirmed?" (owner decision, 5 December 2026),
 * without a database: facts in, blockers out. The three paths that use it are pinned in
 * privateBookingConfirmationPaths.test.ts; confirmIfReady in privateBookingConfirmIfReady.test.ts.
 */

const state = vi.hoisted(() => ({ db: null as any, conflictsFail: false }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/services/private-bookings/conflicts', async () => {
  const actual = await vi.importActual<typeof import('@/services/private-bookings/conflicts')>('@/services/private-bookings/conflicts')
  return {
    ...actual,
    getBookingConflictSummary: vi.fn(async () => {
      if (state.conflictsFail) throw new Error('diary unavailable')
      return []
    }),
  }
})

import {
  CONTRACT_NOT_ACCEPTED_MESSAGE,
  evaluateConfirmation,
  evaluateConfirmationFacts,
  GATE_CHECK_FAILED_REASON,
  type ConfirmationMode,
} from '@/services/private-bookings/confirmation'
import type { HireReadinessFacts, HireRoom } from '@/services/private-bookings/readiness'

const DINING: HireRoom = { id: 'space-dining', name: 'The Dining Room', capacity_seated: 26, capacity_standing: 50, blocks_all_spaces: false, active: true, display_order: 1 }

function facts(overrides: Partial<HireReadinessFacts> = {}): HireReadinessFacts {
  return {
    bookingId: 'booking-1',
    status: 'draft',
    guestCount: 40,
    layout: null,
    rooms: [DINING],
    override: null,
    contractSentAt: '2026-11-20T10:00:00.000Z',
    contractAcceptedAt: '2026-11-21T10:00:00.000Z',
    depositPaidDate: '2026-11-25T10:00:00.000Z',
    depositConfirmedAt: '2026-11-20T10:00:00.000Z',
    depositWaived: false,
    lastConfirmationBlock: null,
    riskStatus: 'normal',
    eventDate: '2027-02-12',
    dateTbd: false,
    internalNotes: null,
    ...overrides,
  }
}

function codes(overrides: Partial<HireReadinessFacts>, mode: ConfirmationMode = 'recheck', conflicts: Array<{ space_name: string; customer_name: string | null; booking_status: string }> | null = []): string[] {
  return evaluateConfirmationFacts({ facts: facts(overrides), rooms: [DINING], conflicts, mode }).blockers.map((blocker) => blocker.code)
}

describe('the rule, blocker by blocker', () => {
  it('is ready when nothing is wrong', () => {
    const result = evaluateConfirmationFacts({ facts: facts(), rooms: [DINING], conflicts: [], mode: 'recheck' })
    expect(result).toMatchObject({ status: 'ready', blockers: [], depositSettled: true })
  })

  it('space_conflict: names the room and who holds it', () => {
    const result = evaluateConfirmationFacts({
      facts: facts(),
      rooms: [DINING],
      conflicts: [{ space_name: 'The Dining Room', customer_name: null, booking_status: 'draft' }],
      mode: 'recheck',
    })
    expect(result.blockers).toEqual([{ code: 'space_conflict', message: 'Space conflict: The Dining Room is held by another booking (draft)' }])
  })

  it('leaves the clash to the caller when it was not checked', () => {
    expect(codes({}, 'manual', null)).toEqual([])
  })

  it('no_room, no_guest_count and over_capacity', () => {
    expect(codes({ rooms: [] })).toEqual(['no_room'])
    expect(codes({ guestCount: null })).toEqual(['no_guest_count'])
    expect(codes({ guestCount: 70 })).toEqual(['over_capacity'])
  })

  it('a manager override covers the guests in exactly those rooms', () => {
    const override = { maxGuests: 70, layout: null, spaceIds: [DINING.id], reason: 'x', grantedAt: '', grantedBy: null }
    expect(codes({ guestCount: 70, override })).toEqual([])
  })

  it('contract_not_sent when it was neither sent nor accepted, in every mode', () => {
    for (const mode of ['payment', 'waiver', 'manual', 'recheck'] as const) {
      expect(codes({ contractSentAt: null, contractAcceptedAt: null }, mode)).toContain('contract_not_sent')
    }
  })

  it('risk_review, gm_approval and risk_rejected; normal, low, approved and unset pass', () => {
    expect(codes({ riskStatus: 'high' })).toEqual(['risk_review'])
    expect(codes({ riskStatus: 'gm_approval_required' })).toEqual(['gm_approval'])
    expect(codes({ riskStatus: 'rejected' })).toEqual(['risk_rejected'])
    for (const riskStatus of ['normal', 'low', 'approved', null, undefined]) {
      expect(codes({ riskStatus })).toEqual([])
    }
  })

  it('deposit_outstanding only when re-checking a draft whose deposit is neither paid nor waived', () => {
    const unsettled = { depositPaidDate: null, depositWaived: false }
    expect(codes(unsettled, 'recheck')).toEqual(['deposit_outstanding'])
    expect(evaluateConfirmationFacts({ facts: facts(unsettled), rooms: [DINING], conflicts: [], mode: 'recheck' }).depositSettled).toBe(false)
    for (const mode of ['payment', 'waiver', 'manual'] as const) expect(codes(unsettled, mode)).toEqual([])
    expect(codes({ depositPaidDate: null, depositWaived: true }, 'recheck')).toEqual([])
  })

  it('reports every problem at once, in the order staff fix them', () => {
    expect(codes({ rooms: [], guestCount: null, contractSentAt: null, contractAcceptedAt: null, riskStatus: 'high' }, 'payment', [
      { space_name: 'The Dining Room', customer_name: 'Pat', booking_status: 'confirmed' },
    ])).toEqual(['space_conflict', 'no_room', 'no_guest_count', 'contract_not_sent', 'risk_review'])
  })
})

describe('the contract, by mode', () => {
  const sentNotAccepted = { contractSentAt: '2026-11-20T10:00:00.000Z', contractAcceptedAt: null }

  it('a signed contract passes in every mode, even when the deposit came first', () => {
    const signed = { contractSentAt: '2026-12-01T10:00:00.000Z', contractAcceptedAt: '2026-12-04T10:00:00.000Z', depositPaidDate: '2026-11-29T10:00:00.000Z' }
    for (const mode of ['payment', 'waiver', 'manual', 'recheck'] as const) expect(codes(signed, mode)).toEqual([])
  })

  it('sent but not signed passes when the deposit is recorded, waived, or confirmed by staff (owner decision D25)', () => {
    for (const mode of ['payment', 'waiver', 'manual'] as const) expect(codes(sentNotAccepted, mode)).toEqual([])
  })

  it('sent before the deposit was paid and not signed passes a re-check (paying was acceptance)', () => {
    expect(codes({ ...sentNotAccepted, depositPaidDate: '2026-11-25T10:00:00.000Z' }, 'recheck')).toEqual([])
  })

  it('contract_not_accepted: the deposit was paid BEFORE the contract went out and nobody has signed', () => {
    const result = evaluateConfirmationFacts({
      facts: facts({ ...sentNotAccepted, contractSentAt: '2026-12-01T10:00:00.000Z', depositPaidDate: '2026-11-29T10:00:00.000Z' }),
      rooms: [DINING],
      conflicts: [],
      mode: 'recheck',
    })
    expect(result.blockers).toEqual([{ code: 'contract_not_accepted', message: CONTRACT_NOT_ACCEPTED_MESSAGE }])
    expect(CONTRACT_NOT_ACCEPTED_MESSAGE).toBe(
      'The deposit was taken before the contract went out, so the customer has not accepted the terms yet. It will confirm when they sign, or when you record their acceptance.'
    )
  })

  it('the same facts still pass at the moment of payment, waiver and manual confirmation', () => {
    const early = { ...sentNotAccepted, contractSentAt: '2026-12-01T10:00:00.000Z', depositPaidDate: '2026-11-29T10:00:00.000Z' }
    for (const mode of ['payment', 'waiver', 'manual'] as const) expect(codes(early, mode)).toEqual([])
  })

  it('a waived deposit has no "paid before" problem', () => {
    expect(codes({ ...sentNotAccepted, depositPaidDate: null, depositWaived: true }, 'recheck')).toEqual([])
  })
})

describe('the loader', () => {
  beforeEach(() => {
    state.conflictsFail = false
    state.db = createFakeSupabase({
      private_bookings: [{
        id: 'booking-1', status: 'draft', guest_count: 40, layout: null, contract_sent_at: '2026-11-20T10:00:00.000Z',
        contract_accepted_at: '2026-11-21T10:00:00.000Z', deposit_paid_date: '2026-11-25T10:00:00.000Z', deposit_waived: false,
        risk_status: 'normal', event_date: '2027-02-12', date_tbd: false, internal_notes: null,
      }],
      private_booking_items: [{ id: 'i1', booking_id: 'booking-1', item_type: 'space', space_id: DINING.id }],
      venue_spaces: [DINING],
      private_booking_audit: [],
    })
  })

  it('judges a booking from the database', async () => {
    expect(await evaluateConfirmation('booking-1')).toMatchObject({ status: 'ready', depositSettled: true })
  })

  it('returns the single check_failed blocker, and never throws, when a read fails', async () => {
    state.db.failures.push({ table: 'private_booking_items', op: 'select', error: { message: 'connection reset' } })
    const result = await evaluateConfirmation('booking-1')
    expect(result).toMatchObject({ status: 'blocked', blockers: [{ code: 'check_failed', message: GATE_CHECK_FAILED_REASON }] })
  })

  it('returns check_failed when the diary cannot be read', async () => {
    state.conflictsFail = true
    const result = await evaluateConfirmation('booking-1')
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['check_failed'])
  })

  it('returns check_failed for a booking that does not exist', async () => {
    const result = await evaluateConfirmation('missing')
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['check_failed'])
  })
})
