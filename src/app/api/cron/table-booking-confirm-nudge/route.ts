/**
 * 14:00 London: the second go at "are you still coming?" for tomorrow's guests.
 *
 * The 10:00 job emails the question. An email that is delivered and never opened leaves the guest
 * unasked, so at 14:00 this job (1) catches up any booking the 10:00 job missed, using the same
 * code, then (2) texts, once, each guest reminded today whose email was not opened and who has not
 * answered. The text is the existing confirm reminder wording with a fresh confirm link.
 *
 * It cancels nothing. All SMS safety applies unchanged: SUSPEND_ALL_COMMS, SUSPEND_ALL_SMS and
 * SUSPEND_EVENT_SMS (the text carries a table booking id), the opt-out and number checks, the
 * hourly and daily limits, quiet hours and the duplicate guard. Nothing here bypasses them.
 *
 * vercel.json runs it at 13:00 and 14:00 UTC; only the run that falls at 14:00 London acts, in
 * winter and in summer. A failure to text is named by booking reference and raises the cron alert.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { withCronRun } from '@/lib/cron/run-recorder'
import { formatTimeInLondon } from '@/lib/dateUtils'
import {
  alertConfirmFailures,
  CONFIRM_NUDGE_LONDON_HOUR,
  isLondonHour,
  runConfirmNudge,
  sendConfirmReminderSweep,
} from '@/lib/table-bookings/confirm-reminder-run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const JOB_NAME = 'table-booking-confirm-nudge'

async function runTableBookingConfirmNudge(request: NextRequest): Promise<Response> {
  const auth = authorizeCronRequest(request)
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const now = new Date()
  if (!isLondonHour(now, CONFIRM_NUDGE_LONDON_HOUR)) {
    return NextResponse.json({ success: true, state: 'not_due', londonTime: formatTimeInLondon(now) })
  }

  const supabase = createAdminClient()
  try {
    // Step A: catch-up, the same selection and send as the 10:00 job.
    const { claimedBookingIds, ...catchUp } = await sendConfirmReminderSweep(supabase)
    // Step B: the text. The bookings step A has only just emailed are left alone.
    const nudge = await runConfirmNudge(supabase, { excludeBookingIds: claimedBookingIds })

    const failedReferences = [...catchUp.failedReferences, ...nudge.failedReferences]
    await alertConfirmFailures(JOB_NAME, failedReferences)

    logger.info('Table booking confirm nudge ran', { metadata: { catchUp, nudge } })
    return NextResponse.json({
      success: true,
      // Flat counts, because the run record keeps top-level numbers only.
      catchUpSent: catchUp.sent,
      catchUpFailed: catchUp.failed,
      considered: nudge.considered,
      sent: nudge.sent,
      skipped: nudge.skipped,
      failed: catchUp.failed + nudge.failed,
      failedReferences,
      catchUpSkipReasons: catchUp.skipReasons,
      skipReasons: nudge.skipReasons,
    })
  } catch (error) {
    logger.error('Table booking confirm nudge cron failed', {
      metadata: { error: error instanceof Error ? error.message : String(error) },
    })
    throw error
  }
}

export const GET = withCronRun(JOB_NAME, runTableBookingConfirmNudge, {
  recording: 'every_run',
  itemFailures: (body) => Number(body.failed ?? 0),
})
