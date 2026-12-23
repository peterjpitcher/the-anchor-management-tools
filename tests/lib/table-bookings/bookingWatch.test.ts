import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '../../helpers/fakeSupabaseDb'

/**
 * The table booking watch (owner decisions, 22 November 2026): the manager is told, once, when
 * website table bookings stop for three days, when the website stops reaching this app, and when
 * the booking routes keep failing. These tests pin each decision, that one spell is one email,
 * and that a booking or a call arriving ends the spell so the next one is reported afresh.
 *
 * Every time is built from a London date and clock time, so the suite reads the same under
 * Europe/London and under UTC.
 */

// The claims the real table would hold, so "already sent" is decided the way production decides it.
const claims = new Map<string, 'processing' | 'emailed'>()

vi.mock('@/lib/api/idempotency', () => ({
  computeIdempotencyRequestHash: (payload: unknown) => JSON.stringify(payload),
  claimIdempotencyKey: vi.fn(async (_supabase: unknown, key: string) => {
    if (claims.has(key)) return { state: 'replay', response: {} }
    claims.set(key, 'processing')
    return { state: 'claimed' }
  }),
  persistIdempotencyResponse: vi.fn(async (_supabase: unknown, key: string) => {
    claims.set(key, 'emailed')
  }),
  releaseIdempotencyClaim: vi.fn(async (_supabase: unknown, key: string) => {
    claims.delete(key)
  }),
}))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { getIsoWeekday, whenLondonClockReaches } from '@/lib/dateUtils'
import { sendEmail } from '@/lib/email/emailService'
import { logger } from '@/lib/logger'
import { MANAGER_ALERT_RECIPIENT } from '@/lib/money-alerts'
import {
  BOOKING_API_ERROR_THRESHOLD,
  bookingApiErrorsAlert,
  buildWatchEmail,
  loadKitchenClosedOn,
  quietBookingsAlert,
  runTableBookingWatch,
  websiteSilentAlert,
} from '@/lib/table-bookings/booking-watch'

const HOUR = 3_600_000

/** An instant from a London date and clock time. */
function london(date: string, time: string): Date {
  const instant = whenLondonClockReaches(date, time)
  if (!instant) throw new Error(`Not a London time: ${date} ${time}`)
  return instant
}

function hoursAfter(from: Date, hours: number): Date {
  return new Date(from.getTime() + hours * HOUR)
}

// Sunday 22 November 2026, 16:00 in the pub.
const NOW = london('2026-11-22', '16:00')
const WEBSITE_KEY = 'key-website'
const PREVIEW_KEY = 'key-preview'

const API_KEYS = [
  { id: WEBSITE_KEY, permissions: ['read:events', 'create:bookings'] },
  { id: PREVIEW_KEY, permissions: ['read:events'] },
]

function websiteBooking(id: string, createdAt: Date, source = 'brand_site') {
  return { id, source, created_at: createdAt.toISOString() }
}

function call(endpoint: string, at: Date, statusCode = 200, apiKeyId = WEBSITE_KEY) {
  return { api_key_id: apiKeyId, endpoint, method: 'GET', status_code: statusCode, created_at: at.toISOString() }
}

/** A website that is working: a booking this morning and a call a few minutes ago. */
function healthyDb(now: Date = NOW) {
  return createFakeDb({
    api_keys: API_KEYS,
    table_bookings: [websiteBooking('booking-1', hoursAfter(now, -7))],
    api_usage: [call('/api/table-bookings/periods', hoursAfter(now, -0.2))],
  })
}

function emailsSent() {
  return vi.mocked(sendEmail).mock.calls.map(([options]) => options)
}

beforeEach(() => {
  claims.clear()
  vi.mocked(sendEmail).mockReset()
  vi.mocked(sendEmail).mockResolvedValue({ success: true } as never)
})

describe('quietBookingsAlert: no website table booking for three days', () => {
  const lastBooking = { id: 'booking-1', createdAt: london('2026-11-19', '09:31').toISOString() }

  it('says nothing while the last website booking is under 72 hours old', () => {
    expect(quietBookingsAlert(lastBooking, hoursAfter(new Date(lastBooking.createdAt), 71.9))).toBeNull()
  })

  it('alerts from 72 hours, saying when the last booking was and what to check', () => {
    const alert = quietBookingsAlert(lastBooking, hoursAfter(new Date(lastBooking.createdAt), 72))
    expect(alert).not.toBeNull()
    expect(alert!.subject).toBe('[TABLE BOOKINGS] No website table bookings for 3 days')
    // 19 November 2026 is a Thursday.
    expect(alert!.intro).toContain('Thursday 19 November at 09:31')
    expect(alert!.intro).toContain('3 days ago')
    expect(alert!.action).toContain('make a test booking')
  })

  it('keeps the same once-only key for as long as the same booking is the last one', () => {
    const first = quietBookingsAlert(lastBooking, hoursAfter(new Date(lastBooking.createdAt), 73))
    const dayLater = quietBookingsAlert(lastBooking, hoursAfter(new Date(lastBooking.createdAt), 97))
    expect(dayLater!.onceKey).toBe(first!.onceKey)
  })

  it('makes a new key once a newer booking has arrived and it has gone quiet again', () => {
    const newer = { id: 'booking-2', createdAt: london('2026-11-23', '12:00').toISOString() }
    expect(quietBookingsAlert(newer, hoursAfter(new Date(newer.createdAt), 5))).toBeNull()
    const again = quietBookingsAlert(newer, hoursAfter(new Date(newer.createdAt), 80))
    expect(again!.onceKey).not.toBe(quietBookingsAlert(lastBooking, NOW)!.onceKey)
  })

  it('alerts when there has never been a website booking', () => {
    const alert = quietBookingsAlert(null, NOW)
    expect(alert!.onceKey).toBe('table-booking-watch:quiet-bookings:none')
    expect(alert!.intro).toContain('No table booking made on the website could be found')
  })
})

describe('websiteSilentAlert: the website has stopped asking for times and tables', () => {
  const lastCall = london('2026-11-22', '09:00').toISOString()

  it('says nothing under six hours and alerts from six', () => {
    expect(websiteSilentAlert(lastCall, hoursAfter(new Date(lastCall), 5.9))).toBeNull()
    const alert = websiteSilentAlert(lastCall, hoursAfter(new Date(lastCall), 7))
    expect(alert!.intro).toContain('Sunday 22 November at 09:00')
    expect(alert!.intro).toContain('7 hours ago')
    expect(alert!.action).toContain('API key')
  })

  it('is keyed on the last call, so one silence is one alert and a new call starts a new one', () => {
    const one = websiteSilentAlert(lastCall, hoursAfter(new Date(lastCall), 7))
    const two = websiteSilentAlert(lastCall, hoursAfter(new Date(lastCall), 30))
    expect(two!.onceKey).toBe(one!.onceKey)
    const laterCall = london('2026-11-24', '10:00').toISOString()
    expect(websiteSilentAlert(laterCall, hoursAfter(new Date(laterCall), 8))!.onceKey).not.toBe(one!.onceKey)
  })

  it('alerts when no call was found at all', () => {
    expect(websiteSilentAlert(null, NOW)!.onceKey).toBe('table-booking-watch:website-silent:none')
  })
})

describe('bookingApiErrorsAlert: the booking routes keep failing', () => {
  const error = (endpoint: string, minutesAgo: number, now: Date = NOW) => ({
    endpoint,
    statusCode: 500,
    at: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
  })

  it('says nothing below the threshold', () => {
    const few = Array.from({ length: BOOKING_API_ERROR_THRESHOLD - 1 }, (_, index) => error('/api/table-bookings', index + 1))
    expect(bookingApiErrorsAlert(few, NOW)).toBeNull()
  })

  it('alerts at the threshold, counting each route in plain words', () => {
    const alert = bookingApiErrorsAlert(
      [error('/api/table-bookings', 50), error('/api/table-bookings/load', 20), error('/api/table-bookings', 5)],
      NOW,
    )
    expect(alert!.subject).toContain('failed 3 website requests')
    expect(alert!.lines).toEqual(['Making a booking: failed 2 times.', 'Checking for free tables: failed 1 time.'])
    expect(alert!.intro).toContain('Sunday 22 November at 15:10')
    expect(alert!.intro).toContain('Sunday 22 November at 15:55')
  })

  it('is keyed on the London day, also just after midnight in summer time', () => {
    // 00:30 in the pub on 1 July is 23:30 on 30 June in UTC.
    const justAfterMidnight = london('2026-07-01', '00:30')
    const alert = bookingApiErrorsAlert(
      [1, 2, 3].map((minutes) => error('/api/table-bookings', minutes, justAfterMidnight)),
      justAfterMidnight,
    )
    expect(alert!.onceKey).toBe('table-booking-watch:booking-api-errors:2026-07-01')
  })
})

describe('buildWatchEmail', () => {
  it('renders the alert with no blanks, and escapes it', () => {
    const alert = quietBookingsAlert({ id: 'b', createdAt: london('2026-11-19', '09:31').toISOString() }, NOW)!
    const email = buildWatchEmail(alert)
    for (const part of [email.subject, email.html, email.text]) {
      expect(part).not.toMatch(/undefined|Invalid Date|NaN/)
    }
    expect(email.text).toContain('This is the only email about this.')
    expect(email.html).toContain('website&#39;s book a table page')
  })
})

describe('runTableBookingWatch', () => {
  it('sends nothing when bookings and calls are arriving', async () => {
    const db = healthyDb()
    const outcomes = await runTableBookingWatch(db.client as never, NOW)
    expect(outcomes.map((outcome) => outcome.alert)).toEqual(['not_needed', 'not_needed', 'not_needed', 'not_needed'])
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('emails the manager once for a quiet spell, however many times it runs', async () => {
    const db = createFakeDb({
      api_keys: API_KEYS,
      // Staff and walk-in bookings keep arriving; only the website has gone quiet.
      table_bookings: [websiteBooking('booking-1', hoursAfter(NOW, -80)), websiteBooking('walk-in-1', hoursAfter(NOW, -1), 'walk-in')],
      api_usage: [call('/api/table-bookings/load', hoursAfter(NOW, -1))],
    })

    const first = await runTableBookingWatch(db.client as never, NOW)
    const second = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))
    const nextDay = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 24))

    expect(first.find((outcome) => outcome.kind === 'quiet_bookings')!.alert).toBe('sent')
    expect(second.find((outcome) => outcome.kind === 'quiet_bookings')!.alert).toBe('already_sent')
    expect(nextDay.find((outcome) => outcome.kind === 'quiet_bookings')!.alert).toBe('already_sent')
    const quietEmails = emailsSent().filter((email) => email.subject.includes('No website table bookings'))
    expect(quietEmails).toHaveLength(1)
    expect(quietEmails[0].to).toBe(MANAGER_ALERT_RECIPIENT)
  })

  it('a website booking ends the spell, and the next quiet spell is reported afresh', async () => {
    const db = createFakeDb({
      api_keys: API_KEYS,
      table_bookings: [websiteBooking('booking-1', hoursAfter(NOW, -80))],
      api_usage: [],
    })
    // The website keeps calling throughout, so only the quiet-bookings check is in play.
    const run = async (at: Date) => {
      db.rows('api_usage').push(call('/api/table-bookings/periods', hoursAfter(at, -0.5)))
      const outcomes = await runTableBookingWatch(db.client as never, at)
      return outcomes.find((outcome) => outcome.kind === 'quiet_bookings')!.alert
    }

    expect(await run(NOW)).toBe('sent')

    db.rows('table_bookings').push(websiteBooking('booking-2', hoursAfter(NOW, 2)))
    expect(await run(hoursAfter(NOW, 3))).toBe('not_needed')
    expect(await run(hoursAfter(NOW, 2 + 71))).toBe('not_needed')

    expect(await run(hoursAfter(NOW, 2 + 73))).toBe('sent')
    expect(await run(hoursAfter(NOW, 2 + 74))).toBe('already_sent')
    expect(emailsSent()).toHaveLength(2)
  })

  it('reports the website going silent once, and only counts calls made with a key that can book', async () => {
    const db = createFakeDb({
      api_keys: API_KEYS,
      table_bookings: [websiteBooking('booking-1', hoursAfter(NOW, -10))],
      api_usage: [
        call('/api/table-bookings/periods', hoursAfter(NOW, -8)),
        // A preview key still calling, and a call that was refused, do not hide the silence.
        call('/api/table-bookings/periods', hoursAfter(NOW, -1), 200, PREVIEW_KEY),
        call('/api/table-bookings/load', hoursAfter(NOW, -1), 400),
      ],
    })

    const first = await runTableBookingWatch(db.client as never, NOW)
    const second = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))
    expect(first.find((outcome) => outcome.kind === 'website_silent')!.alert).toBe('sent')
    expect(second.find((outcome) => outcome.kind === 'website_silent')!.alert).toBe('already_sent')
    expect(emailsSent()).toHaveLength(1)
    expect(emailsSent()[0].subject).toContain('has not reached the booking system')

    // The website comes back: nothing more to say.
    db.rows('api_usage').push(call('/api/table-bookings/load', hoursAfter(NOW, 1.5)))
    const third = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 2))
    expect(third.find((outcome) => outcome.kind === 'website_silent')!.alert).toBe('not_needed')
  })

  it('reports a burst of server errors from the booking routes once a day, and ignores refusals', async () => {
    const db = healthyDb()
    db.rows('api_usage').push(
      call('/api/table-bookings', hoursAfter(NOW, -2), 500),
      call('/api/table-bookings', hoursAfter(NOW, -1), 500),
      call('/api/table-bookings/load', hoursAfter(NOW, -0.5), 500),
      // A guest asked to correct a detail, an old error and another route's error are not counted.
      call('/api/table-bookings', hoursAfter(NOW, -0.4), 400),
      call('/api/table-bookings', hoursAfter(NOW, -5), 500),
      call('/api/event-bookings', hoursAfter(NOW, -0.3), 500),
    )

    const first = await runTableBookingWatch(db.client as never, NOW)
    const second = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))
    expect(first.find((outcome) => outcome.kind === 'booking_api_errors')!.alert).toBe('sent')
    expect(second.find((outcome) => outcome.kind === 'booking_api_errors')!.alert).not.toBe('sent')
    expect(emailsSent()).toHaveLength(1)
    expect(emailsSent()[0].subject).toContain('failed 3 website requests')
  })

  it('tries again next time when the alert email could not be sent', async () => {
    const db = createFakeDb({
      api_keys: API_KEYS,
      table_bookings: [websiteBooking('booking-1', hoursAfter(NOW, -80))],
      api_usage: [call('/api/table-bookings/load', hoursAfter(NOW, -1))],
    })
    vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, error: 'provider down' } as never)

    const first = await runTableBookingWatch(db.client as never, NOW)
    expect(first.find((outcome) => outcome.kind === 'quiet_bookings')).toMatchObject({ alert: 'failed' })

    db.rows('api_usage').push(call('/api/table-bookings/load', hoursAfter(NOW, 0.9)))
    const second = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))
    expect(second.find((outcome) => outcome.kind === 'quiet_bookings')!.alert).toBe('sent')
  })

  it('never reads a failed lookup as "no bookings": the check fails and the others still run', async () => {
    const db = healthyDb()
    db.failNext({ table: 'table_bookings', operation: 'select', message: 'connection refused', times: 1 })

    const outcomes = await runTableBookingWatch(db.client as never, NOW)
    expect(outcomes.find((outcome) => outcome.kind === 'quiet_bookings')).toMatchObject({
      alert: 'failed',
      error: expect.stringContaining('connection refused'),
    })
    expect(outcomes.find((outcome) => outcome.kind === 'website_silent')!.alert).toBe('not_needed')
    expect(outcomes.find((outcome) => outcome.kind === 'booking_api_errors')!.alert).toBe('not_needed')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('fails the website checks rather than guessing when no key that can book is found', async () => {
    const db = createFakeDb({
      api_keys: [{ id: PREVIEW_KEY, permissions: ['read:events'] }],
      table_bookings: [websiteBooking('booking-1', hoursAfter(NOW, -1))],
      api_usage: [],
    })
    const outcomes = await runTableBookingWatch(db.client as never, NOW)
    expect(outcomes.map((outcome) => outcome.alert)).toEqual(['not_needed', 'failed', 'failed', 'not_needed'])
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('runTableBookingWatch: confirmed bookings that owe a deposit', () => {
  /** A confirmed booking that owes an unpaid deposit, unless the overrides say otherwise. */
  function owing(id: string, bookingDate: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      booking_reference: `TB-${id}`,
      booking_date: bookingDate,
      party_size: 8,
      status: 'confirmed',
      payment_status: 'pending',
      deposit_amount: null,
      deposit_amount_locked: null,
      deposit_waived: false,
      booking_type: 'regular',
      christmas_diner_count: null,
      first_name: 'Guest',
      ...overrides,
    }
  }

  function depositCheck(outcomes: Awaited<ReturnType<typeof runTableBookingWatch>>) {
    return outcomes.find((outcome) => outcome.kind === 'deposit_owed')!
  }

  function dbWith(...bookings: Array<Record<string, unknown>>) {
    const db = healthyDb()
    db.rows('table_bookings').push(...bookings)
    return db
  }

  it('emails the manager once a day, listing references, dates and the canonical deposit, and no guest detail', async () => {
    // deposit_amount is null, as the create-order route leaves it: the canonical deposit is 8 x 10.
    const db = dbWith(owing('a1', '2026-11-25'), owing('a2', '2026-11-29', { booking_type: 'christmas', party_size: 4 }))

    const first = await runTableBookingWatch(db.client as never, NOW)
    const second = await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))

    expect(depositCheck(first).alert).toBe('sent')
    expect(depositCheck(second).alert).toBe('already_sent')
    const emails = emailsSent().filter((email) => email.subject.includes('unpaid deposit'))
    expect(emails).toHaveLength(1)
    expect(emails[0].to).toBe(MANAGER_ALERT_RECIPIENT)
    expect(emails[0].subject).toContain('2 confirmed bookings')
    expect(emails[0].text).toContain('TB-a1: Wednesday 25 November, party of 8, deposit £80.00')
    expect(emails[0].text).toContain('TB-a2: Sunday 29 November, party of 4, deposit £40.00')
    expect(emails[0].text).not.toMatch(/Guest|undefined|NaN|Invalid Date/)
  })

  it('reports again the next day while the list is unchanged, and at once when a booking joins it', async () => {
    const db = dbWith(owing('a1', '2026-11-25'))
    expect(depositCheck(await runTableBookingWatch(db.client as never, NOW)).alert).toBe('sent')

    db.rows('table_bookings').push(owing('a2', '2026-11-26'))
    expect(depositCheck(await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))).alert).toBe('sent')
    expect(depositCheck(await runTableBookingWatch(db.client as never, hoursAfter(NOW, 2))).alert).toBe('already_sent')
    expect(depositCheck(await runTableBookingWatch(db.client as never, hoursAfter(NOW, 24))).alert).toBe('sent')
  })

  it('leaves out bookings that do not owe an unpaid deposit within seven days', async () => {
    const db = dbWith(
      owing('paid', '2026-11-25', { payment_status: 'completed' }),
      owing('waiting', '2026-11-25', { status: 'pending_payment' }),
      owing('cancelled', '2026-11-25', { status: 'cancelled' }),
      owing('waived', '2026-11-25', { deposit_waived: true, deposit_amount: 80 }),
      owing('small', '2026-11-25', { party_size: 4 }),
      owing('nothing-stored', '2026-11-25', { party_size: 4, deposit_amount: 0 }),
      owing('too-far', '2026-11-30'),
      owing('past', '2026-11-21'),
    )

    const outcomes = await runTableBookingWatch(db.client as never, NOW)

    expect(depositCheck(outcomes).alert).toBe('not_needed')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('counts a booking that starts today and one seven days away', async () => {
    const db = dbWith(owing('today', '2026-11-22'), owing('edge', '2026-11-29'))
    await runTableBookingWatch(db.client as never, NOW)
    const text = emailsSent()[0].text as string
    expect(text).toContain('TB-today')
    expect(text).toContain('TB-edge')
  })

  it('tries again next time when the alert email could not be sent', async () => {
    const db = dbWith(owing('a1', '2026-11-25'))
    vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, error: 'provider down' } as never)

    expect(depositCheck(await runTableBookingWatch(db.client as never, NOW))).toMatchObject({ alert: 'failed' })
    expect(depositCheck(await runTableBookingWatch(db.client as never, hoursAfter(NOW, 1))).alert).toBe('sent')
  })

  it('never reads a failed lookup as "nothing owed": the check fails and the others still run', async () => {
    const db = dbWith(owing('a1', '2026-11-25'))
    // The first read is the quiet-bookings check; the second is this one.
    db.failNext({ table: 'table_bookings', operation: 'select', message: 'connection refused', times: 2 })

    const outcomes = await runTableBookingWatch(db.client as never, NOW)

    expect(depositCheck(outcomes)).toMatchObject({ alert: 'failed', error: expect.stringContaining('connection refused') })
    expect(outcomes.find((outcome) => outcome.kind === 'website_silent')!.alert).toBe('not_needed')
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('runTableBookingWatch: the website silence limit during a kitchen closure', () => {
  type Hours = {
    is_closed: boolean | null
    is_kitchen_closed: boolean | null
    kitchen_opens: string | null
    kitchen_closes: string | null
  }
  const OPEN: Hours = { is_closed: false, is_kitchen_closed: false, kitchen_opens: '12:00:00', kitchen_closes: '21:00:00' }
  const KITCHEN_CLOSED: Hours = { is_closed: false, is_kitchen_closed: true, kitchen_opens: null, kitchen_closes: null }

  /** A closure as it is entered: special hours for every date from the first to the last. */
  function closure(...dates: string[]) {
    return dates.map((date) => ({ date, ...KITCHEN_CLOSED }))
  }
  // Monday 21 to Thursday 24 December 2026.
  const CHRISTMAS = closure('2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24')

  /** The weekly hours close the kitchen on Mondays. The last call is the only one there is. */
  function silentDb(lastCall: Date, special: Array<Record<string, unknown>> = [], weekly: (isoDate: string) => Hours | null = (isoDate) =>
    getIsoWeekday(isoDate) === 1 ? KITCHEN_CLOSED : OPEN) {
    const db = createFakeDb({
      api_keys: API_KEYS,
      table_bookings: [websiteBooking('booking-1', hoursAfter(lastCall, -1))],
      api_usage: [call('/api/table-bookings/periods', lastCall)],
      special_hours: special,
    })
    const rpc = vi.fn((_name: string, args: Record<string, unknown>) => {
      const row = weekly(args.p_date as string)
      return { data: row ? [row] : [], error: null }
    })
    db.onRpc(rpc)
    return { db, rpc }
  }

  async function silentCheck(db: ReturnType<typeof createFakeDb>, at: Date) {
    const outcomes = await runTableBookingWatch(db.client as never, at)
    return outcomes.find((outcome) => outcome.kind === 'website_silent')!
  }

  function silentEmails() {
    return emailsSent().filter((email) => email.subject.includes('has not reached the booking system'))
  }

  beforeEach(() => {
    vi.mocked(logger.warn).mockReset()
  })

  it('says nothing about the 10.7 hour gap of 22 December 2026', async () => {
    const lastCall = london('2026-12-22', '13:18')
    const { db } = silentDb(lastCall, CHRISTMAS)

    expect((await silentCheck(db, london('2026-12-22', '19:35'))).alert).toBe('not_needed')
    expect((await silentCheck(db, london('2026-12-22', '23:35'))).alert).toBe('not_needed')
    expect(silentEmails()).toHaveLength(0)
  })

  it('still alerts once after 24 hours during a closure, saying why it waited', async () => {
    const lastCall = london('2026-12-22', '13:18')
    const { db } = silentDb(lastCall, CHRISTMAS)

    expect((await silentCheck(db, hoursAfter(lastCall, 23.9))).alert).toBe('not_needed')
    expect((await silentCheck(db, hoursAfter(lastCall, 24.3))).alert).toBe('sent')
    expect((await silentCheck(db, hoursAfter(lastCall, 25.3))).alert).toBe('already_sent')

    expect(silentEmails()).toHaveLength(1)
    const email = silentEmails()[0]
    expect(email.subject).toBe('[TABLE BOOKINGS] The website has not reached the booking system for 24 hours or more')
    expect(email.text).toContain('The kitchen was closed when the calls stopped')
    expect(email.text).toContain('waited 24 hours rather than 6')
    expect(email.text).not.toContain('day and night')
    for (const part of [email.subject, email.html, email.text]) expect(part).not.toMatch(/undefined|Invalid Date|NaN/)
  })

  it('keeps six hours on an ordinary closed Monday', async () => {
    // Monday 16 November 2026, after an open Sunday.
    const lastCall = london('2026-11-16', '10:00')
    const { db } = silentDb(lastCall)

    expect((await silentCheck(db, hoursAfter(lastCall, 7))).alert).toBe('sent')
    expect(silentEmails()[0].subject).toContain('for 6 hours or more')
    expect(silentEmails()[0].text).toContain('day and night')
  })

  it('allows 24 hours from the last closed day, then six again once a call arrives on the reopening day', async () => {
    const lastCall = london('2026-12-24', '23:00')
    const { db } = silentDb(lastCall, CHRISTMAS)
    expect((await silentCheck(db, hoursAfter(lastCall, 8))).alert).toBe('not_needed')

    const reopened = london('2026-12-25', '09:00')
    db.rows('api_usage').push(call('/api/table-bookings/load', reopened))
    expect((await silentCheck(db, hoursAfter(reopened, 7))).alert).toBe('sent')
    expect(silentEmails()[0].subject).toContain('for 6 hours or more')
  })

  it('takes the London date of the last call, also just after midnight in summer time', async () => {
    // 00:30 on Wednesday 1 July in the pub is still 30 June in UTC.
    const lastCall = london('2026-07-01', '00:30')
    const { db } = silentDb(lastCall, closure('2026-06-30', '2026-07-01'))

    expect((await silentCheck(db, hoursAfter(lastCall, 8))).alert).toBe('not_needed')
  })

  it.each([
    ['the weekly hours', (db: ReturnType<typeof createFakeDb>) =>
      db.onRpc(() => ({ data: null, error: { message: 'connection refused' } }))],
    ['the special hours', (db: ReturnType<typeof createFakeDb>) =>
      db.failNext({ table: 'special_hours', operation: 'select', message: 'connection refused' })],
  ])('uses six hours, and still alerts, when %s cannot be read', async (_what, breakIt) => {
    const lastCall = london('2026-12-22', '13:18')
    const { db } = silentDb(lastCall, CHRISTMAS)
    breakIt(db)

    expect((await silentCheck(db, hoursAfter(lastCall, 7))).alert).toBe('sent')
    expect(silentEmails()[0].subject).toContain('for 6 hours or more')
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('reads a closure from the kitchen closed flag or from unset kitchen edges, and special hours can open a Monday', async () => {
    const unset: Hours = { is_closed: false, is_kitchen_closed: false, kitchen_opens: null, kitchen_closes: null }
    const { db } = silentDb(
      NOW,
      [
        { date: '2026-12-22', ...KITCHEN_CLOSED },
        { date: '2026-12-28', ...OPEN },
      ],
      (isoDate) => (isoDate === '2026-12-23' ? unset : getIsoWeekday(isoDate) === 1 ? KITCHEN_CLOSED : OPEN),
    )
    const state = (date: string) => loadKitchenClosedOn(db.client as never, date)

    expect(await state('2026-12-22')).toBe('closed') // special hours: kitchen closed
    expect(await state('2026-12-23')).toBe('closed') // no kitchen edges
    expect(await state('2026-12-21')).toBe('closed') // an ordinary Monday
    expect(await state('2026-12-28')).toBe('open') // a Monday opened by special hours
    expect(await state('2026-12-24')).toBe('open')
  })

  it('calls a date with no weekly and no special hours unknown, not closed', async () => {
    const { db } = silentDb(NOW, [], () => null)
    expect(await loadKitchenClosedOn(db.client as never, '2026-12-22')).toBe('unknown')
  })

  it('reads no hours while the website has called within six hours', async () => {
    const { db, rpc } = silentDb(hoursAfter(NOW, -5.9))

    expect((await silentCheck(db, NOW)).alert).toBe('not_needed')
    expect(rpc).not.toHaveBeenCalled()
  })
})
