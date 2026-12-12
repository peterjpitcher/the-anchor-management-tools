import { NextRequest, NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { withCronRun } from '@/lib/cron/run-recorder'
import { runRightToWorkDaily } from '@/lib/employees/right-to-work-daily'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const JOB_NAME = 'right-to-work-daily'

/**
 * The daily right to work job (owner decision, 12 December 2026), scheduled in vercel.json at
 * 09:15 UTC (09:15 London in winter, 10:15 in summer). Emails the manager inbox the list of
 * current staff with no valid recorded check (only when there is someone) and warnings for
 * documents expiring in 60, 30 and 7 days or today. The work and its rules are in
 * src/lib/employees/right-to-work-daily.ts.
 *
 * Answers 200 when all went, 207 when an email failed or may not have arrived (counted, and
 * withCronRun emails CRON_ALERT_EMAIL), and 500 when it could not read who works here. Counts
 * only in the answer: no names.
 */
async function runRightToWorkDailyRoute(request: NextRequest): Promise<NextResponse> {
  const auth = authorizeCronRequest(request)
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 })
  }

  try {
    const { errors, ...counts } = await runRightToWorkDaily()
    const failedItems = counts.failed + counts.uncertain
    return NextResponse.json(
      { success: failedItems === 0, ...counts, failedItems, errors: errors.slice(0, 20) },
      { status: failedItems > 0 ? 207 : 200 },
    )
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Right to work job failed' },
      { status: 500 },
    )
  }
}

export const GET = withCronRun(JOB_NAME, runRightToWorkDailyRoute, {
  recording: 'every_run',
  itemFailures: (body) => Number(body.failedItems ?? 0),
})
