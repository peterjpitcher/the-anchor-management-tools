/**
 * Texting a guest the day before to ask whether they are still coming.
 *
 * WHY THIS EXISTS: 21% of table bookings in the ninety days to 9 August 2026 never
 * happened. 52 cancelled and 12 no-shows out of 308, and every no-show came from a
 * website booking. Nothing chased any of them.
 *
 * IT DOES NOT CANCEL ANYTHING. A guest who does not answer keeps their table and appears
 * in `table_bookings_awaiting_confirmation` for staff to ring, which is exactly how the
 * pub already handles an unfinished pre-order. Auto-release is a separate decision that
 * should not be taken until there is a real tap rate to look at, because twelve no-shows
 * a quarter does not justify wrongly cancelling even one genuine booking.
 *
 * 10:00 LONDON ALL YEAR. vercel.json runs it at 09:00 and 10:00 UTC and only the run that falls at
 * 10:00 London acts, so winter and summer both land on the same hour. The other run answers
 * not_due and reads nothing.
 *
 * A FAILED SEND IS SEEN, NEVER RE-SENT. The run answer names the booking references that failed and
 * the cron alert inbox is emailed with them. The 14:00 nudge text is the second attempt.
 *
 * WHO GETS ONE IS NOT DECIDED HERE. `decideConfirmReminder` owns that, so the rule can be
 * tested without a database, a clock or Twilio. This route loads, asks, claims and sends.
 *
 * THE LEDGER IS THE IDEMPOTENCY. `table_booking_confirm_reminders` is unique on
 * table_booking_id and the row is claimed BEFORE the send, so two crons racing or one
 * running twice both lose at the database and send nothing. A claimed row is never rolled
 * back on a failed send: deleting it to retry would turn an ambiguous failure (text
 * delivered, log write did not) into a second text to the guest.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { withCronRun } from '@/lib/cron/run-recorder'
import { formatTimeInLondon } from '@/lib/dateUtils'
import {
  alertConfirmFailures,
  CONFIRM_REMINDER_LONDON_HOUR,
  isLondonHour,
  sendConfirmReminderSweep,
} from '@/lib/table-bookings/confirm-reminder-run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const JOB_NAME = 'table-booking-confirm'

/**
 * A sweep that cannot run throws: withCronRun records it as failed, answers 500 and emails
 * CRON_ALERT_EMAIL. A reminder it could not send is counted in `failed`, named in
 * `failedReferences`, and raises the same alert with those references.
 */
async function sendTableBookingConfirmReminders(request: NextRequest): Promise<Response> {
  const auth = authorizeCronRequest(request)
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const now = new Date()
  if (!isLondonHour(now, CONFIRM_REMINDER_LONDON_HOUR)) {
    return NextResponse.json({ success: true, state: 'not_due', londonTime: formatTimeInLondon(now) })
  }

  try {
    const { claimedBookingIds: _claimed, ...result } = await sendConfirmReminderSweep(createAdminClient())
    await alertConfirmFailures(JOB_NAME, result.failedReferences)
    logger.info('Table booking confirm reminders swept', { metadata: { ...result } })
    return NextResponse.json({ success: true, ...result })
  } catch (error) {
    logger.error('Table booking confirm reminder cron failed', {
      metadata: { error: error instanceof Error ? error.message : String(error) },
    })
    throw error
  }
}

export const GET = withCronRun(JOB_NAME, sendTableBookingConfirmReminders, {
  recording: 'every_run',
  itemFailures: (body) => Number(body.failed ?? 0),
})
