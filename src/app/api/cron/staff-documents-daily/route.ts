import { NextRequest, NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { withCronRun } from '@/lib/cron/run-recorder'
import { runStaffDocumentsDaily } from '@/lib/signing/staff-documents-daily'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Each document sent is rendered to a PDF, so a busy morning can take a while.
export const maxDuration = 300

const JOB_NAME = 'staff-documents-daily'

/**
 * Daily at 09:45 UTC (10:45 in summer), after the signing reminders job: new starter documents
 * and their retry, 18th birthdays, pay change notices, the April pay rates reminder and the
 * outstanding staff documents email. The work and its rules are in
 * src/lib/signing/staff-documents-daily.ts. Authorised first, before anything is read.
 *
 * `?lookback=N` (an authorised call only) looks N London days back for birthdays and pay changes,
 * for a re-run after a missed day. Answers 200 when all went, 207 when a step failed or left
 * items (counted, and the runner emails CRON_ALERT_EMAIL), and 500 when the run threw. Counts only
 * in the answer: no names or addresses.
 */
async function runStaffDocumentsDailyRoute(request: NextRequest): Promise<NextResponse> {
  const auth = authorizeCronRequest(request)
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 })
  }
  const raw = request.nextUrl.searchParams.get('lookback')
  const lookback = raw === null ? undefined : Number(raw)
  if (lookback !== undefined && (!Number.isInteger(lookback) || lookback < 0 || lookback > 31)) {
    return NextResponse.json({ error: 'lookback must be a whole number from 0 to 31' }, { status: 400 })
  }

  try {
    const { errors, ...steps } = await runStaffDocumentsDaily({ lookbackDays: lookback })
    return NextResponse.json(
      { success: errors.length === 0, ...steps, failedItems: errors.length, errors: errors.slice(0, 20) },
      { status: errors.length === 0 ? 200 : 207 }
    )
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Staff documents job failed' },
      { status: 500 }
    )
  }
}

export const GET = withCronRun(JOB_NAME, runStaffDocumentsDailyRoute, {
  recording: 'every_run',
  itemFailures: (body) => Number(body.failedItems ?? 0),
})
