import { startOfLondonDayUtc } from '@/lib/dateUtils'
import { logger } from '@/lib/logger'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * One automatic reminder a day to a private booking customer (owner decision, 5 December 2026).
 *
 * One customer had six reminder emails in nine days: contract reminders on the 6th and 10th and
 * balance reminders on the 7th, 12th, 13th and 14th. "An automatic reminder" means a deposit
 * reminder, a balance reminder or a signing reminder for a private booking document. The day
 * before the event ("See you tomorrow"), confirmations, receipts, cancellations and anything a
 * member of staff sends by hand are not reminders under this rule and are never held.
 *
 * Both jobs ask the one question here, "has an automatic reminder gone to this booking today
 * (London day)?", and each takes the answer in the direction that suits it:
 * - the 09:30 signing reminder job holds when one has, and also when this cannot be read: a held
 *   signing reminder is tried again tomorrow and costs nothing;
 * - the 09:00 money reminders yield only to another money reminder, never to a signing one, and
 *   still go when this cannot be read: a balance reminder is tied to a date.
 *
 * Where sends are recorded:
 * - private_booking_send_idempotency: the monitor reserves a row before every cron send, whatever
 *   the channel, so it covers email and text reminders alike;
 * - private_booking_audit, action email_sent: the booking timeline line every email-first send
 *   writes, which also covers a reminder a member of staff approved from the queue;
 * - private_booking_audit, action sms_sent under a reminder's template key: the text that goes by
 *   itself when yesterday's reminder email bounced (delayed-fallback/run.ts). Its reservation and
 *   email line are dated yesterday, so without this the text would not count as today's reminder.
 *   A text staff write by hand carries no reminder template key and is not counted;
 * - signing_events, event reminded: one line for each signing reminder, including one whose
 *   outcome was unknown (it may have gone).
 */

/** The money reminders: the deposit and balance stages. event_reminder_1d is deliberately absent. */
const MONEY_REMINDER_TRIGGERS = [
  'deposit_reminder_7day',
  'deposit_reminder_3day',
  'deposit_reminder_1day',
  'balance_reminder_21day',
  'balance_reminder_16day',
  'balance_reminder_15day',
  'balance_reminder_due',
] as const

const MONEY_REMINDER_TEMPLATE_KEYS = MONEY_REMINDER_TRIGGERS.map((trigger) => `private_booking_${trigger}`)

/** money: deposit and balance reminders only. any: those plus signing reminders. */
export type ReminderScope = 'money' | 'any'

export type ReminderTodayAnswer =
  | { known: true; sent: boolean; source: 'money' | 'signing' | null }
  | { known: false; error: string }

type AdminClient = ReturnType<typeof createAdminClient>

function message(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message)
  return String(error)
}

/**
 * Has an automatic reminder gone to this booking since the London day began? Never throws: a
 * failed read comes back as `known: false` and the caller picks its direction.
 */
export async function readAutomaticReminderToday(input: {
  bookingId: string
  scope: ReminderScope
  now?: Date
  client?: AdminClient
}): Promise<ReminderTodayAnswer> {
  try {
    const client = input.client ?? createAdminClient()
    const since = startOfLondonDayUtc(input.now ?? new Date()).toISOString()

    const { data: reserved, error: reservedError } = await client
      .from('private_booking_send_idempotency')
      .select('trigger_type')
      .eq('booking_id', input.bookingId)
      .in('trigger_type', [...MONEY_REMINDER_TRIGGERS])
      .gte('created_at', since)
    if (reservedError) throw new Error(`reminder reservations: ${reservedError.message}`)
    if ((reserved ?? []).length > 0) return { known: true, sent: true, source: 'money' }

    const { data: emailed, error: emailedError } = await client
      .from('private_booking_audit')
      .select('id')
      .eq('booking_id', input.bookingId)
      .in('action', ['email_sent', 'sms_sent'])
      .in('new_value', MONEY_REMINDER_TEMPLATE_KEYS)
      .gte('performed_at', since)
    if (emailedError) throw new Error(`reminder emails: ${emailedError.message}`)
    if ((emailed ?? []).length > 0) return { known: true, sent: true, source: 'money' }

    if (input.scope === 'any') {
      const { data: documents, error: documentsError } = await client
        .from('signing_documents')
        .select('id')
        .eq('subject_type', 'private_booking')
        .eq('subject_id', input.bookingId)
      if (documentsError) throw new Error(`signing documents: ${documentsError.message}`)
      const ids = ((documents ?? []) as Array<{ id: string }>).map((document) => document.id)
      if (ids.length > 0) {
        const { data: reminded, error: remindedError } = await client
          .from('signing_events')
          .select('id')
          .in('document_id', ids)
          .eq('event', 'reminded')
          .gte('occurred_at', since)
        if (remindedError) throw new Error(`signing reminders: ${remindedError.message}`)
        if ((reminded ?? []).length > 0) return { known: true, sent: true, source: 'signing' }
      }
    }

    return { known: true, sent: false, source: null }
  } catch (error) {
    const text = message(error)
    logger.error('Reminder day guard: could not read what has gone to this booking today', {
      error: error instanceof Error ? error : new Error(text),
      metadata: { bookingId: input.bookingId, scope: input.scope },
    })
    return { known: false, error: text }
  }
}

/**
 * The signing job asks this before it reminds anyone about a private booking document. True means
 * hold the reminder to tomorrow: a reminder has already gone today, or we cannot tell.
 */
export async function shouldHoldSigningReminder(input: {
  bookingId: string
  now?: Date
  client?: AdminClient
}): Promise<{ hold: boolean; reason: 'reminder_already_sent_today' | 'guard_unreadable' | null; error?: string }> {
  const answer = await readAutomaticReminderToday({ ...input, scope: 'any' })
  if (!answer.known) return { hold: true, reason: 'guard_unreadable', error: answer.error }
  return answer.sent ? { hold: true, reason: 'reminder_already_sent_today' } : { hold: false, reason: null }
}

/**
 * The money reminders ask this before they send. True only when another deposit or balance
 * reminder has gone to this booking today. A signing reminder never holds one back, and an
 * unreadable record does not either: money reminders go.
 */
export async function shouldHoldMoneyReminder(input: {
  bookingId: string
  now?: Date
  client?: AdminClient
}): Promise<boolean> {
  const answer = await readAutomaticReminderToday({ ...input, scope: 'money' })
  return answer.known && answer.sent
}
