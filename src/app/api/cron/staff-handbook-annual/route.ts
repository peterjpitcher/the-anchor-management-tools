import { NextRequest, NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { withCronRun } from '@/lib/cron/run-recorder'
import { runStaffHandbookAnnual } from '@/lib/signing/staff-handbook-annual'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// Each handbook is rendered to a PDF as it is sent.
export const maxDuration = 300

const JOB_NAME = 'staff-handbook-annual'

/**
 * Once a year, 09:00 London on 1 January (vercel.json runs `0 9 1 1 *`, which is 09:00 GMT):
 * sends the staff handbook and privacy notice to every active member of staff with an email, once
 * per person per London year. The work and its rules are in src/lib/signing/staff-handbook-annual.ts.
 *
 * Acts only when the London date is 1 January. `?force=1` (an authorised call only: the secret is
 * checked first) runs it on any date, for a re-run after a partial one. Answers 200 when all went,
 * 207 when some failed or were left (counted, and the runner emails CRON_ALERT_EMAIL), and 500 when
 * it could not even read who to send to. Counts only in the answer.
 */
async function runStaffHandbookAnnualRoute(request: NextRequest): Promise<NextResponse> {
  const auth = authorizeCronRequest(request)
  if (!auth.authorized) {
    return NextResponse.json({ error: auth.reason || 'Unauthorized' }, { status: 401 })
  }
  const force = request.nextUrl.searchParams.get('force') === '1'

  try {
    const { errors, ...counts } = await runStaffHandbookAnnual({ force })
    const incomplete = counts.failed > 0 || counts.notAttempted > 0
    return NextResponse.json(
      { success: !incomplete, ...counts, failedItems: counts.failed + counts.notAttempted, errors: errors.slice(0, 20) },
      { status: incomplete ? 207 : 200 }
    )
  } catch (error) {
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Staff handbook job failed' },
      { status: 500 }
    )
  }
}

export const GET = withCronRun(JOB_NAME, runStaffHandbookAnnualRoute, {
  recording: 'every_run',
  itemFailures: (body) => Number(body.failedItems ?? 0),
})
