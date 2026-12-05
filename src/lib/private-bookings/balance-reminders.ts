/**
 * Balance reminders by email (owner decision, 11 September 2026): "send them by email
 * automatically from now on, don't send historic ones". The messaging flag that switched this on,
 * private_booking_balance_email_auto, was on from 15 September and is gone (owner decision D16,
 * 26 October 2026): this is simply how balance reminders work now.
 *
 * Every balance reminder the monitor queues carries this marker in its metadata. A balance
 * reminder row without it was queued before the switch (the backlog that waited for approval
 * from July) and is never sent: Approve and Send Now refuse it. This does not depend on those rows
 * being cancelled in the database.
 *
 * Kept free of imports so the text queue can read it without pulling anything else in.
 */
export const BALANCE_REMINDER_EMAIL_AUTO_MARKER = 'balance_email_auto'

/** Every balance reminder trigger, the current four and the older three that may still be queued. */
const BALANCE_REMINDER_TRIGGERS = new Set<string>([
  'balance_reminder_21day',
  'balance_reminder_16day',
  'balance_reminder_15day',
  'balance_reminder_due',
  'balance_reminder_14day',
  'balance_reminder_7day',
  'balance_reminder_1day',
])

export function isBalanceReminderTrigger(triggerType: string | null | undefined): boolean {
  return typeof triggerType === 'string' && BALANCE_REMINDER_TRIGGERS.has(triggerType)
}

/** A queued balance reminder from before the switch: never to be sent once the flag is on. */
export function isHistoricBalanceReminderRow(row: {
  trigger_type?: string | null
  metadata?: Record<string, unknown> | null
}): boolean {
  if (!isBalanceReminderTrigger(row.trigger_type)) return false
  return row.metadata?.[BALANCE_REMINDER_EMAIL_AUTO_MARKER] !== true
}

export const HISTORIC_BALANCE_REMINDER_REFUSAL =
  'This balance reminder was queued before balance reminders moved to email, so it will not be sent. Reject it to clear it from the queue.'

/**
 * The two balance reminder stages retired on 5 December 2026 (owner decision): 2 days before the
 * due date and the day itself. Nothing schedules them any more, but a row stored under one of them
 * (a queued text, a past send) keeps its name, and a queued one must never go out: the text queue
 * refuses it and the daily sweep cancels it (see queue-staleness.ts and queue-cleanup.ts).
 */
const RETIRED_BALANCE_REMINDER_TRIGGERS = new Set<string>(['balance_reminder_16day', 'balance_reminder_due'])

export function isRetiredBalanceReminderTrigger(triggerType: string | null | undefined): boolean {
  return typeof triggerType === 'string' && RETIRED_BALANCE_REMINDER_TRIGGERS.has(triggerType)
}

export const RETIRED_BALANCE_REMINDER_REFUSAL =
  'This balance reminder is no longer sent (balance reminders now go a week before the due date and the day before), so it will not be sent. Reject it to clear it from the queue.'
