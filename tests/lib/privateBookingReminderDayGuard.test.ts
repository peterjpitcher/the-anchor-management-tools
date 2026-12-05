// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '../helpers/fakeSupabaseDb'
import {
  readAutomaticReminderToday,
  shouldHoldMoneyReminder,
  shouldHoldSigningReminder,
} from '@/lib/private-bookings/reminder-day-guard'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('the guard must be given its client in these tests') } }))

/**
 * One automatic reminder a day to a private booking customer (owner decision, 5 December 2026).
 * 09:30 UTC on 20 September 2026 is 10:30 in London (BST), so the London day began at 23:00 UTC on
 * the 19th.
 */
const NOW = new Date('2026-09-20T09:30:00.000Z')
const BOOKING = 'booking-1'
const OTHER = 'booking-2'
const TODAY_9AM = '2026-09-20T09:00:00.000Z'
const LAST_NIGHT_BEFORE_MIDNIGHT = '2026-09-19T22:59:00.000Z'
const MIDNIGHT = '2026-09-19T23:00:00.000Z'

type Row = Record<string, unknown>

function setup(seed: Record<string, Row[]> = {}) {
  const db = createFakeDb({
    private_booking_send_idempotency: [],
    private_booking_audit: [],
    signing_documents: [{ id: 'doc-contract', subject_type: 'private_booking', subject_id: BOOKING }],
    signing_events: [],
    ...seed,
  })
  return { db, client: db.client as never }
}

function reserved(trigger: string, createdAt: string, bookingId = BOOKING): Row {
  return { idempotency_key: `${bookingId}:${trigger}:x`, booking_id: bookingId, trigger_type: trigger, window_key: 'x', created_at: createdAt }
}

describe('has an automatic reminder gone to this booking today?', () => {
  it('says no when nothing has gone, in both directions', async () => {
    const { client } = setup()
    expect(await readAutomaticReminderToday({ bookingId: BOOKING, scope: 'any', now: NOW, client })).toEqual({ known: true, sent: false, source: null })
    expect(await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).toEqual({ hold: false, reason: null })
    expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(false)
  })

  it.each([
    'deposit_reminder_7day',
    'deposit_reminder_3day',
    'deposit_reminder_1day',
    'balance_reminder_21day',
    'balance_reminder_15day',
  ])('a %s reserved today holds a signing reminder and another money reminder', async (trigger) => {
    const { client } = setup({ private_booking_send_idempotency: [reserved(trigger, TODAY_9AM)] })
    expect(await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).toEqual({ hold: true, reason: 'reminder_already_sent_today' })
    expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(true)
  })

  it('the London day starts at midnight London, not midnight UTC', async () => {
    const before = setup({ private_booking_send_idempotency: [reserved('balance_reminder_21day', LAST_NIGHT_BEFORE_MIDNIGHT)] })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client: before.client })).hold).toBe(false)
    const after = setup({ private_booking_send_idempotency: [reserved('balance_reminder_21day', MIDNIGHT)] })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client: after.client })).hold).toBe(true)
  })

  it('in winter the London day starts at midnight UTC', async () => {
    const winter = new Date('2026-12-05T09:30:00.000Z')
    const yesterday = setup({ private_booking_send_idempotency: [reserved('balance_reminder_21day', '2026-12-04T23:59:00.000Z')] })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: winter, client: yesterday.client })).hold).toBe(false)
    const today = setup({ private_booking_send_idempotency: [reserved('balance_reminder_21day', '2026-12-05T00:00:00.000Z')] })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: winter, client: today.client })).hold).toBe(true)
  })

  it('the day-before event reminder is not an automatic reminder under this rule', async () => {
    const { client } = setup({
      private_booking_send_idempotency: [reserved('event_reminder_1d', TODAY_9AM)],
      private_booking_audit: [{ id: 'a1', booking_id: BOOKING, action: 'email_sent', new_value: 'private_booking_event_reminder_1d', performed_at: TODAY_9AM }],
    })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).hold).toBe(false)
    expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(false)
  })

  it('another booking\'s reminder does not count', async () => {
    const { client } = setup({ private_booking_send_idempotency: [reserved('balance_reminder_21day', TODAY_9AM, OTHER)] })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).hold).toBe(false)
  })

  it('a reminder email on the booking timeline today counts, whatever sent it', async () => {
    const { client } = setup({
      private_booking_audit: [{ id: 'a1', booking_id: BOOKING, action: 'email_sent', new_value: 'private_booking_balance_reminder_15day', performed_at: TODAY_9AM }],
    })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).hold).toBe(true)
  })

  it('the text that replaces a bounced reminder email counts on the day the text goes', async () => {
    // Yesterday's email bounced: its reservation and email line are dated yesterday, the text today.
    const { client } = setup({
      private_booking_send_idempotency: [reserved('balance_reminder_21day', LAST_NIGHT_BEFORE_MIDNIGHT)],
      private_booking_audit: [
        { id: 'a1', booking_id: BOOKING, action: 'email_sent', new_value: 'private_booking_balance_reminder_21day', performed_at: LAST_NIGHT_BEFORE_MIDNIGHT },
        { id: 'a2', booking_id: BOOKING, action: 'sms_sent', new_value: 'private_booking_balance_reminder_21day', performed_at: TODAY_9AM },
      ],
    })
    expect(await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).toEqual({ hold: true, reason: 'reminder_already_sent_today' })
    expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(true)
  })

  it('a text staff sent by hand today is not a reminder', async () => {
    const { client } = setup({
      private_booking_audit: [{ id: 'a1', booking_id: BOOKING, action: 'sms_sent', new_value: 'manual', performed_at: TODAY_9AM }],
    })
    expect(await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).toEqual({ hold: false, reason: null })
  })

  it('a confirmation or receipt email today is not a reminder', async () => {
    const { client } = setup({
      private_booking_audit: [
        { id: 'a1', booking_id: BOOKING, action: 'email_sent', new_value: 'private_booking_booking_confirmed', performed_at: TODAY_9AM },
        { id: 'a2', booking_id: BOOKING, action: 'email_sent', new_value: 'private_booking_deposit_received', performed_at: TODAY_9AM },
      ],
    })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).hold).toBe(false)
  })

  it('a signing reminder today holds another signing reminder, but never a money reminder', async () => {
    const { client } = setup({
      signing_events: [{ id: 'e1', document_id: 'doc-contract', event: 'reminded', occurred_at: TODAY_9AM }],
    })
    expect(await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).toEqual({ hold: true, reason: 'reminder_already_sent_today' })
    expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(false)
  })

  it('a signing reminder from yesterday, or a different event today, does not count', async () => {
    const { client } = setup({
      signing_events: [
        { id: 'e1', document_id: 'doc-contract', event: 'reminded', occurred_at: LAST_NIGHT_BEFORE_MIDNIGHT },
        { id: 'e2', document_id: 'doc-contract', event: 'sent', occurred_at: TODAY_9AM },
        { id: 'e3', document_id: 'doc-contract', event: 'resent', occurred_at: TODAY_9AM },
      ],
    })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).hold).toBe(false)
  })

  it('a signing reminder on another booking\'s document does not count', async () => {
    const { client } = setup({
      signing_documents: [{ id: 'doc-other', subject_type: 'private_booking', subject_id: OTHER }],
      signing_events: [{ id: 'e1', document_id: 'doc-other', event: 'reminded', occurred_at: TODAY_9AM }],
    })
    expect((await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })).hold).toBe(false)
  })
})

describe('when the record cannot be read', () => {
  it.each(['private_booking_send_idempotency', 'private_booking_audit', 'signing_documents', 'signing_events'])(
    'a failed read of %s holds the signing reminder (it tries again tomorrow)',
    async (table) => {
      const { db, client } = setup({
        signing_events: [{ id: 'e0', document_id: 'doc-contract', event: 'sent', occurred_at: TODAY_9AM }],
      })
      db.failNext({ table, operation: 'select', message: 'connection reset' })
      const verdict = await shouldHoldSigningReminder({ bookingId: BOOKING, now: NOW, client })
      expect(verdict).toMatchObject({ hold: true, reason: 'guard_unreadable' })
      expect(verdict.error).toContain('connection reset')
    }
  )

  it.each(['private_booking_send_idempotency', 'private_booking_audit'])(
    'a failed read of %s still lets a money reminder go (it is tied to a date)',
    async (table) => {
      const { db, client } = setup()
      db.failNext({ table, operation: 'select', message: 'connection reset' })
      expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(false)
    }
  )

  it('a money reminder does not read the signing tables at all', async () => {
    const { db, client } = setup()
    db.failNext({ table: 'signing_events', operation: 'select', message: 'would fail' })
    expect(await shouldHoldMoneyReminder({ bookingId: BOOKING, now: NOW, client })).toBe(false)
  })
})
