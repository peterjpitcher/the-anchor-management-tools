import { reportCronFailure } from '@/lib/cron/alerting'
import { getErrorMessage } from '@/lib/errors'
import { SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name'
import { hasLeft } from '@/lib/employees/current-staff'
import { toLocalIsoDate } from '@/lib/dateUtils'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import {
  employeesWithHandbookInYear,
  issueStaffHandbook,
  londonYearOf,
  type HandbookEmployee,
} from './staff-handbook'

/**
 * The 1 January job: send the staff handbook and privacy notice to every active member of staff
 * with an email, once per person per London calendar year.
 *
 * - Acts only when the London date is 1 January, unless `force` is set (an authorised cron call
 *   with ?force=1, for a re-run after a partial one).
 * - Skips anyone who already has a handbook created this London year (any status but voided), so
 *   a second run, or a person who was sent one as a new starter in January, is not sent another.
 *   A handbook still waiting from an earlier year does not count: the new one replaces it.
 * - Sends in batches of HANDBOOK_BATCH_SIZE, one after another (each send renders a PDF), within a
 *   time budget. Whatever is left when the budget runs out is counted as `notAttempted` and raised
 *   in the alert; a forced re-run carries on from there.
 * - Never retries a failed email on its own. Email kill switches are honoured by the send path:
 *   a suspended send is counted as `suspended`, not as a failure.
 */

export const HANDBOOK_BATCH_SIZE = 10
/** Leaves room under the route's 300 second limit for the alert and the answer. */
export const HANDBOOK_TIME_BUDGET_MS = 240_000
const JOB_NAME = 'staff-handbook-annual'

export interface StaffHandbookAnnualRun {
  /** False when the date gate stopped the run. */
  ran: boolean
  londonDate: string
  considered: number
  sent: number
  /** Already had one this year, or one waiting. */
  alreadyHave: number
  /** No email address on the record. */
  noEmail: number
  /** Email is switched off: created, but the link was not emailed. */
  suspended: number
  /** The link email did not definitely go, or the send threw. */
  failed: number
  /** Left unsent because the time budget ran out. */
  notAttempted: number
  errors: string[]
}

/** True on 1 January, London time. */
export function isLondonNewYearsDay(now: Date): boolean {
  return toLocalIsoDate(now).slice(5) === '01-01'
}

export async function runStaffHandbookAnnual(options: {
  now?: Date
  force?: boolean
  timeBudgetMs?: number
} = {}): Promise<StaffHandbookAnnualRun> {
  const now = options.now ?? new Date()
  const run: StaffHandbookAnnualRun = {
    ran: false, londonDate: toLocalIsoDate(now), considered: 0, sent: 0, alreadyHave: 0,
    noEmail: 0, suspended: 0, failed: 0, notAttempted: 0, errors: [],
  }
  if (!options.force && !isLondonNewYearsDay(now)) return run
  run.ran = true

  const started = Date.now()
  const budget = options.timeBudgetMs ?? HANDBOOK_TIME_BUDGET_MS
  const admin = createAdminClient()

  let staff: Array<HandbookEmployee & { status: string; employment_end_date: string | null }>
  let already: ReadonlySet<string>
  try {
    staff = await fetchAllRows(
      (from, to) =>
        admin
          .from('employees')
          .select('employee_id, first_name, last_name, email_address, date_of_birth, status, employment_end_date')
          .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
          .order('employee_id', { ascending: true })
          .range(from, to),
      { label: 'current staff for the annual handbook' }
    )
    already = await employeesWithHandbookInYear(londonYearOf(now))
  } catch (error) {
    // Nothing was sent. The route answers 500, which emails the alert address.
    throw new Error(`Could not read who to send the staff handbook to: ${getErrorMessage(error)}`)
  }

  const todo: HandbookEmployee[] = []
  for (const person of staff) {
    if (hasLeft(person, run.londonDate)) continue
    run.considered += 1
    if (already.has(person.employee_id)) run.alreadyHave += 1
    else if (!person.email_address?.trim()) run.noEmail += 1
    else todo.push(person)
  }

  let done = 0
  outer: for (let offset = 0; offset < todo.length; offset += HANDBOOK_BATCH_SIZE) {
    for (const person of todo.slice(offset, offset + HANDBOOK_BATCH_SIZE)) {
      if (Date.now() - started > budget) {
        run.notAttempted = todo.length - done
        break outer
      }
      done += 1
      try {
        const outcome = await issueStaffHandbook({ employee: person, sender: null, onlyIfNone: true, replaceEarlierOpen: true, sentThisYear: already, now })
        if (outcome.status === 'skipped') {
          run.alreadyHave += 1
          continue
        }
        const delivery = outcome.result.deliveries.find((item) => item.email_status === 'failed' || item.email_status === 'none')
        if (!delivery) run.sent += 1
        else if (delivery.code === 'email_suspended') run.suspended += 1
        else {
          run.failed += 1
          run.errors.push(`${person.employee_id}: link email did not go${delivery.uncertain === false ? '' : ' (it may have)'}`)
        }
      } catch (error) {
        run.failed += 1
        // The id only: no names or addresses in an alert.
        run.errors.push(`${person.employee_id}: ${getErrorMessage(error)}`)
      }
    }
  }

  if (run.failed > 0 || run.notAttempted > 0) {
    try {
      await reportCronFailure(
        JOB_NAME,
        new Error(
          `${run.failed} staff handbook(s) failed and ${run.notAttempted} were not attempted. Nothing is retried automatically. For the ones not attempted, and any send that threw before a document was made, run the job again with ?force=1 (anyone who already has this year's handbook is skipped). For a handbook that was created but whose link email did not go, that person is skipped by a re-run: open their Signing tab and use Send New Link.`
        ),
        { sent: run.sent, failed: run.failed, notAttempted: run.notAttempted, suspended: run.suspended, errors: run.errors.slice(0, 20) }
      )
    } catch {
      // The run record and the logs are the fallback.
    }
  }
  return run
}
