import { describe, expect, it, vi, beforeEach } from 'vitest'

/**
 * A TABLE BOOKING'S DEPOSIT FOLLOWS ITS PARTY SIZE (owner decision D20; BK-042, BK-043, BK-044).
 *
 *  - An unpaid deposit follows the new size, or is cleared when the new size owes nothing.
 *  - A paid deposit is never charged again. A paid group deposit whose party gets smaller in time
 *    has the deposit for the places dropped refunded (owner decision, 6 December 2026); in every
 *    other case it is settled on the bill and the booking is flagged for a manager.
 *  - A confirmed booking that grows across the line becomes a hold until its deposit is paid, as a
 *    new booking of that size would be (owner decision, 6 December 2026). From 26 October to
 *    6 December 2026 it stayed confirmed with the deposit owed (BK-044), which let a party book
 *    six, add two and never pay.
 *  - A booking that declined the Christmas menu follows the ordinary 7-or-more rule. Every booking
 *    in the Christmas window carries the period id, and keying on it skipped the group deposit.
 *
 * And, as before: nothing is ever silently zeroed. Twelve guests on a per-head GBP 25 period,
 * amended to eight, once had GBP 300 owed written down to GBP 0 with nothing logged.
 */

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/sms/bulk', () => ({ getSmartFirstName: vi.fn((n: string) => n) }))
vi.mock('@/lib/sms/support', () => ({ ensureReplyInstruction: vi.fn((b: string) => b) }))
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
const logAuditEvent = vi.fn(async () => undefined)
vi.mock('@/services/audit', () => ({ AuditService: { logAuditEvent: (...args: unknown[]) => logAuditEvent(...(args as [])) } }))

const refundDepositForSmallerParty = vi.fn()
vi.mock('@/lib/table-bookings/refunds', () => ({
  refundDepositForSmallerParty: (...args: unknown[]) => refundDepositForSmallerParty(...args),
}))

const START = '2026-12-05T19:00:00.000Z'
const createTablePaymentToken = vi.fn(async (_db: unknown, input: { holdExpiresAt: string }) => ({
  url: 'https://example.test/pay',
  expiresAt: input.holdExpiresAt,
}))
vi.mock('@/lib/table-bookings/bookings', () => ({
  createTablePaymentToken: (...args: unknown[]) => createTablePaymentToken(...(args as [unknown, { holdExpiresAt: string }])),
}))

const { applyPartySizeDepositTransition, checkPartySizeDepositCanProceed, PARTY_SIZE_DEPOSIT_COLUMNS } = await import('./staff-deposit-transitions')

type UpdateCall = Record<string, unknown>

/** Captures every write, because the whole point is what does and does not get written. */
function fakeSupabase(updates: UpdateCall[], resolver?: (args: Record<string, unknown>) => unknown) {
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    if (fn !== 'resolve_table_booking_deposit') return { data: null, error: { message: `unexpected rpc ${fn}` } }
    return resolver ? { data: resolver(args), error: null } : { data: null, error: { message: 'no resolver' } }
  })
  const chain = () => {
    const builder: Record<string, unknown> = {}
    for (const method of ['eq', 'is', 'neq']) builder[method] = vi.fn(() => builder)
    builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve)
    return builder
  }
  return {
    client: {
      rpc,
      from: vi.fn(() => ({
        update: vi.fn((values: UpdateCall) => {
          updates.push(values)
          return chain()
        }),
      })),
    } as never,
    rpc,
  }
}

function booking(overrides: Record<string, unknown> = {}) {
  return {
    id: 'b-1',
    customer_id: 'c-1',
    party_size: 5,
    status: 'confirmed',
    payment_status: null,
    booking_type: 'regular',
    booking_date: '2026-12-05',
    start_datetime: START,
    deposit_amount: null,
    deposit_amount_locked: null,
    deposit_waived: false,
    deposit_rule: 'none',
    paypal_deposit_capture_id: null,
    booking_period_id: null,
    booking_period_name: null,
    booking_period_answer: null,
    ...overrides,
  }
}

const christmasPeriod = {
  booking_type: 'christmas',
  booking_period_id: 'p-christmas',
  booking_period_name: 'Christmas dinner 2026',
  booking_period_answer: true,
}

/** resolve_table_booking_deposit for the Christmas 2026 period: GBP 10 a head, 4 to 20 guests. */
function christmasResolver(args: Record<string, unknown>) {
  const size = Number(args.p_party_size)
  if (size < 4) return { ok: false, error_code: 'period_party_too_small' }
  return { ok: true, required: true, amount: size * 10, rule: 'period', basis: 'per_head', rate: 10 }
}

async function change(
  supabase: ReturnType<typeof fakeSupabase>,
  bookingRow: Record<string, unknown>,
  previousPartySize: number,
  newPartySize: number
) {
  return applyPartySizeDepositTransition(supabase.client, {
    booking: bookingRow as never,
    previousPartySize,
    newPartySize,
    sendSms: false,
    appBaseUrl: 'https://example.test',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-01T10:00:00.000Z'))
  // Unless a test says otherwise, the refund declines and the deposit is left for a manager.
  refundDepositForSmallerParty.mockResolvedValue({ refunded: false, reason: 'not_automatic' })
})

describe('a confirmed booking that grows across the line is held until its deposit is paid', () => {
  it('becomes a hold for 24 hours when the booking is further away than that', async () => {
    const updates: UpdateCall[] = []
    const result = await change(fakeSupabase(updates), booking(), 5, 8)

    // "Now" is 1 November 10:00 UTC and the booking is on 5 December.
    const in24Hours = '2026-11-02T10:00:00.000Z'
    expect(result).toMatchObject({ state: 'deposit_required', depositAmount: 80, stillConfirmed: false, holdExpiresAt: in24Hours })
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      status: 'pending_payment',
      payment_status: 'pending',
      hold_expires_at: in24Hours,
      deposit_amount: 80,
      deposit_rule: 'group',
      paypal_deposit_order_id: null,
    })
    expect(createTablePaymentToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ holdExpiresAt: in24Hours }))
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'table_booking.deposit_owed',
      new_values: expect.objectContaining({ status: 'pending_payment', deposit_amount: 80 }),
    }))
  })

  it('stays confirmed with the deposit owed when the change is inside 24 hours of the start', async () => {
    // Owner decision, 6 December 2026: a hold that short would cancel a table hours before the
    // party arrives, so nothing is left for the timeout job to cancel.
    vi.setSystemTime(new Date('2026-12-05T12:00:00.000Z'))
    const updates: UpdateCall[] = []
    const result = await change(fakeSupabase(updates), booking(), 5, 8)

    expect(result).toMatchObject({ state: 'deposit_required', depositAmount: 80, holdExpiresAt: START, stillConfirmed: true })
    expect(updates).toHaveLength(1)
    expect(updates[0]).not.toHaveProperty('status')
    expect(updates[0]).toMatchObject({ payment_status: 'pending', hold_expires_at: START, deposit_amount: 80 })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'table_booking.deposit_owed',
      new_values: expect.objectContaining({ status: 'confirmed', deposit_amount: 80 }),
      additional_info: expect.objectContaining({ stays_confirmed: true }),
    }))
  })

  it('is still a hold when the booking is exactly 24 hours away', async () => {
    vi.setSystemTime(new Date(Date.parse(START) - 24 * 60 * 60 * 1000))
    const updates: UpdateCall[] = []
    const result = await change(fakeSupabase(updates), booking(), 5, 8)

    expect(result).toMatchObject({ state: 'deposit_required', holdExpiresAt: START, stillConfirmed: false })
    expect(updates[0]).toMatchObject({ status: 'pending_payment', hold_expires_at: START })
  })

  it('refuses, and writes nothing, once the booking has started', async () => {
    vi.setSystemTime(new Date('2026-12-05T19:30:00.000Z'))
    const updates: UpdateCall[] = []

    await expect(change(fakeSupabase(updates), booking(), 5, 8)).rejects.toThrow('already started')
    expect(updates).toHaveLength(0)
  })

  it('goes back to confirmed, with nothing owed, when the party drops under the line before paying', async () => {
    const updates: UpdateCall[] = []
    const held = booking({ party_size: 8, status: 'pending_payment', payment_status: 'pending', deposit_amount: 80, deposit_rule: 'group' })

    expect((await change(fakeSupabase(updates), held, 8, 6)).state).toBe('deposit_cleared')
    expect(updates[0]).toMatchObject({ status: 'confirmed', payment_status: null, hold_expires_at: null, deposit_amount: null })
  })

  it('leaves a party of six alone', async () => {
    const updates: UpdateCall[] = []
    expect((await change(fakeSupabase(updates), booking({ party_size: 4 }), 4, 6)).state).toBe('unchanged')
    expect(updates).toHaveLength(0)
  })

  it('asks at exactly seven', async () => {
    const updates: UpdateCall[] = []
    expect(await change(fakeSupabase(updates), booking({ party_size: 6 }), 6, 7)).toMatchObject({ state: 'deposit_required', depositAmount: 70 })
  })
})

// Owner decision, 6 December 2026: the threshold moved from 15 to 7 and bookings already taken are
// left alone. A booking that was over the line at its old size and owes nothing was taken without a
// deposit on purpose, so a later change of size asks for nothing. Only a party that grows ACROSS
// the line is asked.
describe('a booking taken without a deposit before the rule moved is left alone', () => {
  it.each([
    ['shrinks but stays over the line', 10, 9],
    ['grows', 10, 12],
    ['grows past the old line of fifteen', 12, 16],
  ])('asks for nothing when a party of ten or twelve %s', async (_label, from, to) => {
    const updates: UpdateCall[] = []
    const result = await change(fakeSupabase(updates), booking({ party_size: from }), from, to)

    expect(result).toEqual({ state: 'unchanged' })
    expect(updates).toHaveLength(0)
    expect(createTablePaymentToken).not.toHaveBeenCalled()
  })

  it('asks for nothing when it drops under the line, and asks if it later grows back across it', async () => {
    const updates: UpdateCall[] = []
    expect((await change(fakeSupabase(updates), booking({ party_size: 10 }), 10, 6)).state).toBe('unchanged')
    expect(updates).toHaveLength(0)
    expect(await change(fakeSupabase(updates), booking({ party_size: 6 }), 6, 10)).toMatchObject({ state: 'deposit_required', depositAmount: 100 })
  })

  it('records nothing when it grows while seated', async () => {
    const updates: UpdateCall[] = []
    const result = await applyPartySizeDepositTransition(fakeSupabase(updates).client, {
      booking: booking({ party_size: 10 }) as never,
      previousPartySize: 10,
      newPartySize: 12,
      sendSms: false,
      appBaseUrl: 'https://example.test',
      seatedNow: true,
    })

    expect(result).toEqual({ state: 'unchanged' })
    expect(updates).toHaveLength(0)
  })
})

describe('a booking that declined the Christmas menu follows the ordinary rule (BK-042)', () => {
  it('owes the group deposit when a declined party of 5 grows to 8', async () => {
    const updates: UpdateCall[] = []
    const supabase = fakeSupabase(updates, christmasResolver)
    const result = await change(
      supabase,
      booking({ booking_period_id: 'p-christmas', booking_period_name: 'Christmas dinner 2026', booking_period_answer: false }),
      5,
      8
    )

    expect(result).toMatchObject({ state: 'deposit_required', depositAmount: 80 })
    expect(updates[0]).toMatchObject({ deposit_amount: 80, deposit_rule: 'group' })
    // Priced by the group rule; the period's terms never applied to this booking.
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

describe('an unpaid deposit follows the new size (D20)', () => {
  it('re-prices an unpaid Christmas deposit when the party shrinks from 16 to 12', async () => {
    const updates: UpdateCall[] = []
    const supabase = fakeSupabase(updates, christmasResolver)
    const result = await change(
      supabase,
      booking({ ...christmasPeriod, party_size: 16, status: 'pending_payment', payment_status: 'pending', deposit_amount: 160, deposit_rule: 'period' }),
      16,
      12
    )

    expect(result).toMatchObject({ state: 'deposit_repriced', previousAmount: 160, depositAmount: 120 })
    expect(supabase.rpc).toHaveBeenCalledWith('resolve_table_booking_deposit', {
      p_party_size: 12,
      p_booking_date: '2026-12-05',
      p_period_id: 'p-christmas',
      p_period_answer: true,
      p_deposit_waived: false,
    })
    // The new figure, and a new PayPal order for it. The booking still waits for its deposit.
    expect(updates).toEqual([
      { deposit_amount: 120, deposit_rule: 'period', deposit_basis: 'per_head', deposit_rate: 10, paypal_deposit_order_id: null },
    ])
    if (result.state === 'deposit_repriced') expect(result.message).toBe('The deposit now follows the party size: £120.00 (was £160.00).')
  })

  it('re-prices a confirmed booking that already owes a group deposit', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates),
      booking({ party_size: 16, payment_status: 'pending', deposit_amount: 160, deposit_rule: 'group' }),
      16,
      18
    )

    expect(result).toMatchObject({ state: 'deposit_repriced', depositAmount: 180 })
    expect(updates[0]).not.toHaveProperty('status')
  })

  it('clears an unpaid group deposit when the party drops below seven', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates),
      booking({ party_size: 16, status: 'pending_payment', payment_status: 'pending', deposit_amount: 160, deposit_rule: 'group' }),
      16,
      6
    )

    expect(result.state).toBe('deposit_cleared')
    expect(updates[0]).toMatchObject({ status: 'confirmed', payment_status: null, hold_expires_at: null, deposit_amount: null, deposit_rule: 'none' })
  })
})

describe('a paid deposit is settled on the bill and flagged for a manager (BK-043)', () => {
  it('never re-prices a paid deposit when the party grows, and flags it with what the new size owes', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates),
      booking({ party_size: 16, payment_status: 'completed', deposit_amount_locked: 160, paypal_deposit_capture_id: 'CAP-1' }),
      16,
      20
    )

    expect(result.state).toBe('manual_review')
    expect(updates).toHaveLength(1)
    expect(Object.keys(updates[0]).sort()).toEqual(['deposit_review_needed_at', 'deposit_review_note'])
    expect(updates[0].deposit_review_note).toBe(
      'Party size 16 to 20. The £160.00 deposit is paid; for 20 people it would be £200.00. Settle the difference on the bill.'
    )
    expect(createTablePaymentToken).not.toHaveBeenCalled()
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ operation_type: 'table_booking.deposit_review_needed', resource_id: 'b-1' }))
  })

  it('flags a paid deposit when the party shrinks below seven, and keeps every penny', async () => {
    const updates: UpdateCall[] = []
    const result = await change(fakeSupabase(updates), booking({ party_size: 16, payment_status: 'completed', deposit_amount_locked: 160 }), 16, 6)

    expect(result.state).toBe('manual_review')
    expect(updates[0].deposit_review_note).toBe(
      'Party size 16 to 6. The £160.00 deposit is paid; a party of 6 would owe no deposit. Settle the difference on the bill.'
    )
    for (const write of updates) {
      expect(write).not.toHaveProperty('deposit_amount')
      expect(write).not.toHaveProperty('payment_status')
    }
  })

  it('flags a paid Christmas deposit rather than charging or refunding the difference', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates, christmasResolver),
      booking({ ...christmasPeriod, party_size: 16, payment_status: 'completed', deposit_amount_locked: 160 }),
      16,
      18
    )

    expect(result.state).toBe('manual_review')
    if (result.state === 'manual_review') expect(result.message).toContain('flagged for a manager')
  })
})

// Owner decision, 6 December 2026: reduce a paid party 2 or more days before and the deposit for
// the places dropped goes back. The refund itself (and every reason it refuses) is tested in
// refunds.smaller-party.test.ts; these tests are about when the change asks for it.
describe('a paid group deposit follows a party that gets smaller', () => {
  const paidTen = () =>
    booking({ party_size: 10, payment_status: 'completed', deposit_amount: 100, deposit_amount_locked: 100, deposit_rule: 'group', paypal_deposit_capture_id: 'CAP-10' })

  it('refunds the places dropped, flags nothing, and tells staff what is still held', async () => {
    refundDepositForSmallerParty.mockResolvedValue({ refunded: true, amountGbp: 20, heldGbp: 80, refundId: 'REF-1' })
    const updates: UpdateCall[] = []

    const result = await change(fakeSupabase(updates), paidTen(), 10, 8)

    expect(refundDepositForSmallerParty).toHaveBeenCalledWith('b-1', { newPartySize: 8, owedAtNewSizeGbp: 80 })
    expect(result).toEqual({
      state: 'deposit_part_refunded',
      refundedAmount: 20,
      depositAmount: 80,
      message: "£20.00 of the deposit has been refunded to the guest's PayPal for the places dropped. £80.00 is still held and comes off the bill.",
    })
    // No manager flag: there is nothing left to settle.
    expect(updates).toHaveLength(0)
  })

  it('leaves the deposit for a manager, as before, when the refund does not apply', async () => {
    const updates: UpdateCall[] = []

    const result = await change(fakeSupabase(updates), paidTen(), 10, 8)

    expect(result.state).toBe('manual_review')
    expect(updates[0].deposit_review_note).toBe(
      'Party size 10 to 8. The £100.00 deposit is paid; for 8 people it would be £80.00. Settle the difference on the bill.'
    )
  })

  it('tells a manager when the guest is due money that PayPal could not send', async () => {
    refundDepositForSmallerParty.mockResolvedValue({ refunded: false, reason: 'refund_failed', amountGbp: 20 })
    const updates: UpdateCall[] = []

    const result = await change(fakeSupabase(updates), paidTen(), 10, 8)

    expect(result.state).toBe('manual_review')
    expect(updates[0].deposit_review_note).toBe(
      'Party size 10 to 8. The £100.00 deposit is paid; for 8 people it would be £80.00. Settle the difference on the bill. ' +
        'The guest is due £20.00 back for the places dropped, but PayPal could not send it: refund it from the booking.'
    )
  })

  it('never asks for a refund when the party grows', async () => {
    const updates: UpdateCall[] = []
    expect((await change(fakeSupabase(updates), paidTen(), 10, 12)).state).toBe('manual_review')
    expect(refundDepositForSmallerParty).not.toHaveBeenCalled()
  })

  it('never asks for a refund on a seasonal deposit', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates, christmasResolver),
      booking({ ...christmasPeriod, party_size: 10, payment_status: 'completed', deposit_amount_locked: 100, deposit_rule: 'period' }),
      10,
      8
    )

    expect(result.state).toBe('manual_review')
    expect(refundDepositForSmallerParty).not.toHaveBeenCalled()
  })

  it('sends a party that drops under the line to a manager, and says the guest is due it back when in time', async () => {
    const updates: UpdateCall[] = []

    const result = await change(fakeSupabase(updates), paidTen(), 10, 6)

    expect(refundDepositForSmallerParty).not.toHaveBeenCalled()
    expect(result.state).toBe('manual_review')
    // The booking is on 5 December and "now" is 1 November.
    expect(updates[0].deposit_review_note).toBe(
      'Party size 10 to 6. The £100.00 deposit is paid; a party of 6 would owe no deposit. ' +
        'The change is 2 or more days before the booking, so the guest is due it back: refund it from the booking.'
    )
  })

  it('says to settle it on the bill when a party drops under the line the day before', async () => {
    vi.setSystemTime(new Date('2026-12-04T10:00:00.000Z'))
    const updates: UpdateCall[] = []

    await change(fakeSupabase(updates), paidTen(), 10, 6)

    expect(updates[0].deposit_review_note).toBe(
      'Party size 10 to 6. The £100.00 deposit is paid; a party of 6 would owe no deposit. Settle the difference on the bill.'
    )
  })
})

describe('nothing is ever silently zeroed', () => {
  it('leaves a seasonal deposit as it is, and flags it, when its new figure cannot be worked out', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates, () => ({ ok: false, error_code: 'period_inactive' })),
      booking({ booking_period_id: 'p-mothers', booking_period_name: "Mother's Day 2027", booking_period_answer: true, party_size: 12, status: 'pending_payment', payment_status: 'pending', deposit_amount: 300 }),
      12,
      8
    )

    expect(result).toMatchObject({ state: 'manual_review', depositAmount: 300 })
    expect(updates).toHaveLength(1)
    expect(Object.keys(updates[0]).sort()).toEqual(['deposit_review_needed_at', 'deposit_review_note'])
    expect(updates[0].deposit_review_note).toContain('so it stays at £300.00')
  })

  it('never prices a Christmas booking that carries no period by the group rule', async () => {
    const updates: UpdateCall[] = []
    const result = await change(
      fakeSupabase(updates),
      booking({ booking_type: 'christmas', party_size: 6, status: 'pending_payment', payment_status: 'pending', deposit_amount: 60 }),
      6,
      8
    )

    expect(result.state).toBe('manual_review')
    for (const write of updates) expect(write).not.toHaveProperty('deposit_amount')
  })

  it('leaves a waived deposit waived', async () => {
    const updates: UpdateCall[] = []
    expect((await change(fakeSupabase(updates), booking({ deposit_waived: true }), 12, 20)).state).toBe('unchanged')
    expect(updates).toHaveLength(0)
  })

  it('asks a manager rather than a guest when an unconfirmed booking grows into a deposit', async () => {
    const updates: UpdateCall[] = []
    const result = await change(fakeSupabase(updates), booking({ status: 'visited_waiting_for_review' }), 5, 8)

    expect(result.state).toBe('manual_review')
    expect(createTablePaymentToken).not.toHaveBeenCalled()
  })
})

describe('both party-size routes hand the deposit columns in', () => {
  /**
   * The rules above are only reachable if the change actually SELECTs the period answer and the
   * payment state. Without booking_period_answer a declined Christmas booking cannot be told from
   * an accepted one, and without the capture id a paid deposit could be re-priced.
   */
  it('reads the transition columns, before the change, in the one handler both staff routes call', async () => {
    for (const column of ['booking_period_answer', 'booking_period_id', 'booking_date', 'paypal_deposit_capture_id', 'deposit_amount_locked', 'deposit_rule']) {
      expect(PARTY_SIZE_DEPOSIT_COLUMNS).toContain(column)
    }
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const handler = readFileSync(join(process.cwd(), 'src/lib/table-bookings/party-size-change.ts'), 'utf8')
    expect(handler).toContain('PARTY_SIZE_DEPOSIT_COLUMNS')
    // And a deposit left for a manager reaches the person who made the change.
    expect(handler).toContain("depositTransition?.state === 'manual_review'")
    const guestPath = readFileSync(join(process.cwd(), 'src/lib/table-bookings/manage-booking.ts'), 'utf8')
    expect(guestPath).toContain('.select(`booking_reference, ${PARTY_SIZE_DEPOSIT_COLUMNS}`)')

    const routes: Array<[string, string]> = [
      ['src/app/api/foh/bookings/[id]/party-size/route.ts', "'foh'"],
      ['src/app/api/boh/table-bookings/[id]/party-size/route.ts', "'boh'"],
    ]
    for (const [route, surface] of routes) {
      const source = readFileSync(join(process.cwd(), route), 'utf8')
      expect(source, route).toContain(`changeTableBookingPartySize(request, context, ${surface})`)
      expect(source, route).not.toContain('applyPartySizeDepositTransition')
    }
  })
})

// Owner decision, 22 November 2026: a party that grows to 7 or more while it is already at its
// table is not put in front of a payment screen. A booking not yet seated still owes the deposit.
describe('a party that grows past the deposit rule while seated owes no deposit', () => {
  const seatedChange = (supabase: ReturnType<typeof fakeSupabase>, bookingRow: Record<string, unknown>, from: number, to: number) =>
    applyPartySizeDepositTransition(supabase.client, {
      booking: bookingRow as never,
      previousPartySize: from,
      newPartySize: to,
      sendSms: false,
      appBaseUrl: 'https://example.test',
      seatedNow: true,
    })

  it('records the deposit as not required, says why on the audit row, and asks the guest for nothing', async () => {
    // The booking started an hour ago: asking for a deposit now used to throw.
    vi.setSystemTime(new Date('2026-12-05T20:00:00.000Z'))
    const updates: UpdateCall[] = []

    const result = await seatedChange(fakeSupabase(updates), booking(), 5, 8)

    expect(result).toMatchObject({ state: 'deposit_not_required_seated' })
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ deposit_waived: true, deposit_rule: 'waived', payment_status: null, deposit_amount: null })
    expect(createTablePaymentToken).not.toHaveBeenCalled()
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      operation_type: 'table_booking.deposit_waived',
      additional_info: expect.objectContaining({ reason: 'party_grew_while_seated', deposit_not_asked_for: 80 }),
    }))
  })

  it('leaves a seated party alone when the new size owes nothing', async () => {
    const updates: UpdateCall[] = []

    const result = await seatedChange(fakeSupabase(updates), booking(), 4, 6)

    expect(result).toEqual({ state: 'unchanged' })
    expect(updates).toHaveLength(0)
  })

  it('still asks a booking that is not yet seated for the deposit', async () => {
    const updates: UpdateCall[] = []

    const result = await change(fakeSupabase(updates), booking(), 5, 8)

    expect(result).toMatchObject({ state: 'deposit_required', depositAmount: 80, stillConfirmed: false })
    expect(updates[0]).not.toHaveProperty('deposit_waived')
  })
})

/**
 * checkPartySizeDepositCanProceed is asked before a party-size change is saved. It copies the one
 * branch of applyPartySizeDepositTransition that asks a confirmed booking for a new deposit, so
 * these pin the two together: whatever the check lets through, the step does; whatever the step
 * would throw on, the check refuses first (review of 12 December 2026).
 */
describe('the pre-save deposit check agrees with the deposit step', () => {
  const ask = (bookingRow: Record<string, unknown>, sendSms = true) =>
    checkPartySizeDepositCanProceed(fakeSupabase([]).client, {
      booking: bookingRow as never,
      previousPartySize: 5,
      newPartySize: 8,
      sendSms,
    })

  it('refuses a booking with no customer, which the step throws on', async () => {
    const row = booking({ customer_id: null })
    expect(await ask(row)).toMatchObject({ ok: false })
    await expect(change(fakeSupabase([]), row, 5, 8)).rejects.toThrow(/no customer/)
  })

  it('refuses a booking that has started, which the step throws on', async () => {
    const row = booking({ start_datetime: '2026-10-31T19:00:00.000Z' })
    expect(await ask(row)).toMatchObject({ ok: false })
    await expect(change(fakeSupabase([]), row, 5, 8)).rejects.toThrow(/already started/)
  })

  it('lets through what the step carries out, with or without a message when the booking is not held', async () => {
    expect(await ask(booking())).toEqual({ ok: true })
    expect(await change(fakeSupabase([]), booking(), 5, 8)).toMatchObject({ state: 'deposit_required' })
    // Not messaged and further than 24 hours away: the step would hold the booking, so it is refused.
    expect(await ask(booking(), false)).toMatchObject({ ok: false })
    // Inside 24 hours the booking stays confirmed, so no message is no problem.
    const soon = booking({ start_datetime: '2026-11-01T18:00:00.000Z' })
    expect(await ask(soon, false)).toEqual({ ok: true })
    expect(await change(fakeSupabase([]), soon, 5, 8)).toMatchObject({ state: 'deposit_required', stillConfirmed: true })
  })

  it('stays out of the way of everything else', async () => {
    expect(await ask(booking({ deposit_waived: true }))).toEqual({ ok: true })
    expect(await ask(booking({ status: 'pending_payment', payment_status: 'pending' }))).toEqual({ ok: true })
    expect(await ask(booking({ payment_status: 'completed' }))).toEqual({ ok: true })
    expect(await ask(booking({ customer_id: null, deposit_waived: true }))).toEqual({ ok: true })
  })
})
