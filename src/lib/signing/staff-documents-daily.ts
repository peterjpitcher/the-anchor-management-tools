import { reportCronFailure } from '@/lib/cron/alerting'
import { getErrorMessage } from '@/lib/errors'
import { toLocalIsoDate } from '@/lib/dateUtils'
import { runNewStarterSweep, type NewStarterSweepRun } from './new-starter'
import { runPayChangeNotices, type PayNoticeRun } from './pay-change'
import { runPayRatesReminder, type PayRatesReminderRun } from './pay-rates-reminder'
import { runEighteenthBirthdays, type EighteenthBirthdayRun } from './staff-birthdays'
import { runOptOutTemplateReminder, runOutstandingStaffDocuments, type OptOutTemplateReminderRun, type OutstandingStaffDocumentsRun } from './staff-document-alerts'

/**
 * The daily staff documents job (owner decisions 1, 2, 5, 6 and 7, 12 December 2026), one cron so
 * the order is fixed and the steps share one run record and one failure alert:
 *
 *   1. new starters: retry anyone whose documents were blocked or cut short (A1, A2);
 *   2. 18th birthdays: opt-out and alcohol authorisation, on the day (C1);
 *   3. pay change notices: any rate that changed, including on a birthday (C2);
 *   4. the April pay rates reminder, 1 March to 1 April (C3);
 *   5. the opt-out template email, only while the template is off and someone is waiting;
 *   6. the outstanding staff documents email, only when something is waiting (A3).
 *
 * Runs after the daily signing job (09:30), which expires old requests, so the list is current.
 * Each step is independent: one failing is reported and the rest still run. Every email goes
 * through sendEmail, so the kill switches apply. Never retries a failed email on its own.
 */

const JOB_NAME = 'staff-documents-daily'

export interface StaffDocumentsDailyRun {
  londonDate: string
  newStarters: NewStarterSweepRun | null
  birthdays: EighteenthBirthdayRun | null
  payNotices: PayNoticeRun | null
  payRatesReminder: PayRatesReminderRun | null
  optOutTemplate: OptOutTemplateReminderRun | null
  outstanding: OutstandingStaffDocumentsRun | null
  /** One line per step that failed or left items behind. No names or addresses. */
  errors: string[]
}

export async function runStaffDocumentsDaily(options: { now?: Date; lookbackDays?: number } = {}): Promise<StaffDocumentsDailyRun> {
  const now = options.now ?? new Date()
  const run: StaffDocumentsDailyRun = {
    londonDate: toLocalIsoDate(now),
    newStarters: null,
    birthdays: null,
    payNotices: null,
    payRatesReminder: null,
    optOutTemplate: null,
    outstanding: null,
    errors: [],
  }
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work()
    } catch (error) {
      run.errors.push(`${name}: ${getErrorMessage(error)}`)
      return null
    }
  }

  run.newStarters = await step('new starters', () => runNewStarterSweep({ now, timeBudgetMs: 100_000 }))
  if (run.newStarters) {
    run.errors.push(...run.newStarters.errors.map((line) => `new starters: ${line}`))
    if (run.newStarters.notAttempted > 0) run.errors.push(`new starters: ${run.newStarters.notAttempted} not attempted (out of time)`)
  }
  run.birthdays = await step('18th birthdays', () => runEighteenthBirthdays({ now, lookbackDays: options.lookbackDays }))
  if (run.birthdays) run.errors.push(...run.birthdays.errors.map((line) => `18th birthdays: ${line}`))
  run.payNotices = await step('pay change notices', () => runPayChangeNotices({ now, lookbackDays: options.lookbackDays, timeBudgetMs: 60_000 }))
  if (run.payNotices) {
    run.errors.push(...run.payNotices.errors.map((line) => `pay change notices: ${line}`))
    if (run.payNotices.notAttempted > 0) run.errors.push(`pay change notices: ${run.payNotices.notAttempted} not attempted (out of time)`)
  }
  run.payRatesReminder = await step('pay rates reminder', () => runPayRatesReminder({ now }))
  run.optOutTemplate = await step('opt-out template', () =>
    runOptOutTemplateReminder({ now, people: [...(run.newStarters?.optOutPending ?? []), ...(run.birthdays?.optOutPending ?? [])] })
  )
  run.outstanding = await step('outstanding documents', () => runOutstandingStaffDocuments({ now }))

  if (run.errors.length > 0) {
    try {
      await reportCronFailure(JOB_NAME, new Error(`${run.errors.length} item(s) failed or were left`), {
        errors: run.errors.slice(0, 20),
        newStarters: run.newStarters && { considered: run.newStarters.considered, stillBlocked: run.newStarters.stillBlocked },
        birthdays: run.birthdays && { turning: run.birthdays.turning, blocked: run.birthdays.blocked },
        payNotices: run.payNotices && { sent: run.payNotices.sent, failed: run.payNotices.failed },
      })
    } catch {
      // The run record and the logs are the fallback.
    }
  }
  return run
}
