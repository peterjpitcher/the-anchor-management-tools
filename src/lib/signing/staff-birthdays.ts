import { toLocalIsoDate } from '@/lib/dateUtils'
import { hasLeft } from '@/lib/employees/current-staff'
import { SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name'
import { getAppUrl } from '@/lib/env'
import { getErrorMessage } from '@/lib/errors'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { issueAdultDocuments } from './new-starter'
import { runPayChangeNotices } from './pay-change'
import { datesBackFrom, turnsEighteenOn } from './staff-age'
import { employeeName, STAFF_EMPLOYEE_COLUMNS, type StaffEmployee } from './staff-employee'
import { buildNewStarterProblemsEmail } from './staff-notice-emails'
import { noticeFailure, sendManagerNotice } from './staff-notices'

/**
 * The 18th birthday job (owner decision 5, 12 December 2026). On the London date someone turns 18
 * they are sent the 48-hour week opt-out (a free choice: they can decline it) and the alcohol
 * sales authorisation in Billy Summers's name, and a written pay change notice if their age band
 * rate changes with the birthday. A birthday on 29 February counts on 28 February in a year with
 * no 29 February (src/lib/signing/staff-age.ts).
 *
 * Acts only on the day itself (`lookbackDays` is 0 unless an authorised call asks for more, for a
 * re-run after a missed day). Idempotent: anyone who already has either document in any state but
 * voided is skipped, and a notice is filed per change. Leavers are skipped. If something cannot be
 * sent, the manager mailbox is told what and who, once that day; the job does not retry on later
 * days, so the email says to send it from the Signing tab. Never bypasses the email kill switches.
 * Not a server action.
 */

export interface EighteenthBirthdayRun {
  londonDate: string
  considered: number
  /** People who turned 18 in the dates looked at. */
  turning: number
  documentsSent: number
  /** People left with something not sent, who were emailed about to the manager mailbox. */
  blocked: number
  managerEmails: number
  payNoticesSent: number
  errors: string[]
}

export async function runEighteenthBirthdays(options: { now?: Date; lookbackDays?: number } = {}): Promise<EighteenthBirthdayRun> {
  const now = options.now ?? new Date()
  const today = toLocalIsoDate(now)
  const run: EighteenthBirthdayRun = { londonDate: today, considered: 0, turning: 0, documentsSent: 0, blocked: 0, managerEmails: 0, payNoticesSent: 0, errors: [] }
  const dates = datesBackFrom(today, options.lookbackDays ?? 0)

  let staff: StaffEmployee[]
  try {
    staff = await fetchAllRows<StaffEmployee>(
      (from, to) =>
        createAdminClient()
          .from('employees')
          .select(STAFF_EMPLOYEE_COLUMNS)
          .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
          .not('date_of_birth', 'is', null)
          .order('employee_id', { ascending: true })
          .range(from, to),
      { label: 'current staff for the 18th birthday job' }
    )
  } catch (error) {
    throw new Error(`Could not read who is turning 18: ${getErrorMessage(error)}`)
  }

  const turning: Array<{ person: StaffEmployee; date: string }> = []
  for (const person of staff) {
    if (hasLeft(person, today)) continue
    run.considered += 1
    const date = dates.find((candidate) => turnsEighteenOn(person.date_of_birth, candidate))
    if (date) turning.push({ person, date })
  }
  run.turning = turning.length

  for (const { person, date } of turning) {
    try {
      const outcome = await issueAdultDocuments(person, { trigger: 'eighteenth_birthday', today })
      run.documentsSent += outcome.results.filter((item) => item.outcome === 'sent' || item.outcome === 'suspended').length
      if (outcome.problems.length > 0) {
        run.blocked += 1
        const sent = await sendManagerNotice({
          email: buildNewStarterProblemsEmail({
            employeeName: employeeName(person) || person.employee_id,
            problems: outcome.problems,
            employeeUrl: `${getAppUrl()}/employees/${person.employee_id}`,
            occasion: { kind: 'eighteenth_birthday', date },
          }),
          onceKey: `eighteenth-docs:${person.employee_id}:${today}`,
          ttlHours: 30,
          metadata: { employee_id: person.employee_id },
        })
        if (sent.sent) run.managerEmails += 1
        const failure = noticeFailure(sent)
        if (failure) run.errors.push(`${person.employee_id}: manager email not sent: ${failure}`)
      }
    } catch (error) {
      run.errors.push(`${person.employee_id}: ${getErrorMessage(error)}`)
    }
  }

  // A pay change notice if the age band rate changes with the birthday. The pay job finds the
  // change by comparing rates, so this and the daily pay job can never send two for one change.
  if (turning.length > 0) {
    try {
      const pay = await runPayChangeNotices({ now, onlyEmployeeIds: turning.map((item) => item.person.employee_id) })
      run.payNoticesSent += pay.sent
      run.errors.push(...pay.errors)
    } catch (error) {
      run.errors.push(`pay change notices: ${getErrorMessage(error)}`)
    }
  }
  return run
}
