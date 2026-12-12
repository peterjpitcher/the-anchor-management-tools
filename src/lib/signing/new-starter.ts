import { logAuditEvent } from '@/app/actions/audit'
import { after } from 'next/server'
import { getTodayIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
import { hasLeft } from '@/lib/employees/current-staff'
import { SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name'
import { getAppUrl } from '@/lib/env'
import { getErrorMessage } from '@/lib/errors'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { getCompanySignatory, getDpsSignatory } from './company-signatory'
import { issueAlcoholAuthorisation } from './issue-alcohol'
import { issueEmploymentAgreement } from './issue-agreement'
import { noticeFailure, sendManagerNotice } from './staff-notices'
import { buildNewStarterProblemsEmail, type NewStarterProblem } from './staff-notice-emails'
import { isEighteenOrOver } from './staff-age'
import { employeeName, loadStaffEmployee, STAFF_EMPLOYEE_COLUMNS, workerParty, type StaffEmployee } from './staff-employee'
import { issueStaffHandbook } from './staff-handbook'
import { sendTemplateSigningRequest } from './send-template'
import { SigningError, type CreateSigningRequestResult } from './service'
import type { SigningStaffUser } from './staff'
import { SINGLE_TEMPLATE_SLUGS } from './template-fields'
import { TemplateMergeError } from './template-render'
import type { SigningKind } from './types'

/**
 * The documents a new starter is sent when they finish onboarding, with no one pressing a button
 * (owner decision, 12 December 2026, tasks/spec-2026-12-12-automated-onboarding.md):
 *
 *   1. the worker agreement, signed for the business by Peter Pitcher;
 *   2. the staff handbook and privacy notice;
 *   3. if 18 or over on the London date: the 48-hour week opt-out (a free choice, the worker can
 *      decline it on the signing page) and the alcohol sales authorisation, in Billy Summers's
 *      name as Designated Premises Supervisor under his standing authorisation.
 *
 * Nothing here is a server action: the caller is the onboarding completion, the daily job and
 * the 18th birthday job. The Signing tab buttons are unchanged (the alcohol button still needs
 * Billy's own login).
 *
 * Every step is independent and idempotent. A step that cannot go (a blank on the record, a
 * template switched off, a signatory not found, an error) is skipped, the rest still go, and the
 * manager mailbox is told what to fix, at most once a day per person. Whether something is
 * "pending" is derived, not stored: the person finished onboarding on or after
 * NEW_STARTER_AUTOMATION_FROM and has no document of that kind that is not voided. An agreement
 * that was declined or expired is not re-sent (the expiry emails the manager instead).
 */

/**
 * Only people who finish onboarding on or after this London date are covered, so the first run
 * after release never sends an agreement to staff who were taken on before it. Set to the release
 * date; a person onboarded between this date and the release is picked up by the first run.
 */
export const NEW_STARTER_AUTOMATION_FROM = '2026-12-12'

/**
 * `template_pending`: the 48-hour opt-out template is switched off or unfinished. Not a fault in
 * the person's record, so it is not a "problem" for the per-person email: it is retried on every
 * daily run and listed in one daily email to the manager mailbox (owner, 12 December 2026).
 */
export type NewStarterDocumentOutcome = 'sent' | 'already' | 'blocked' | 'failed' | 'suspended' | 'not_applicable' | 'template_pending'

/** A person who has not been offered the opt-out because its template is not available. */
export interface OptOutPendingPerson {
  employeeId: string
  name: string
}

const TEMPLATE_UNAVAILABLE_CODES = ['template_inactive', 'template_incomplete', 'template_missing', 'template_retired']

export function isTemplateUnavailable(error: unknown): boolean {
  return error instanceof SigningError && TEMPLATE_UNAVAILABLE_CODES.includes(error.code)
}

export interface NewStarterDocumentResult {
  kind: SigningKind
  outcome: NewStarterDocumentOutcome
}

export interface NewStarterIssueRun {
  employeeId: string
  /** False when the person was not found or has left: nothing was sent. */
  considered: boolean
  results: NewStarterDocumentResult[]
  problems: NewStarterProblem[]
  /** Set when the opt-out could not go because its template is not available. */
  optOutPending?: OptOutPendingPerson
}

/** A kind a person already has, in any state but voided: waiting, signed, declined or expired. */
async function kindsAlreadyHeld(employeeId: string, kinds: SigningKind[]): Promise<Set<string>> {
  const { data, error } = await createAdminClient()
    .from('signing_documents')
    .select('kind, status')
    .eq('subject_type', 'employee')
    .eq('subject_id', employeeId)
    .in('kind', kinds)
    .neq('status', 'voided')
  if (error) throw new Error(`Could not check which documents ${employeeId} already has: ${error.message}`)
  return new Set(((data ?? []) as Array<{ kind: string }>).map((row) => row.kind))
}

/** A link email that did not go, or went nowhere, as a problem for the manager. Null when fine. */
function deliveryProblem(document: string, result: CreateSigningRequestResult): { problem: NewStarterProblem | null; suspended: boolean } {
  let suspended = false
  for (const delivery of result.deliveries) {
    if (delivery.email_status === 'none') {
      return { problem: { document, fix: 'it was created, but there is no email address on their record, so use "Sign in Person" on their Signing tab.', retry: false }, suspended }
    }
    if (delivery.email_status === 'failed') {
      if (delivery.code === 'email_suspended') {
        suspended = true
        continue
      }
      return {
        problem: { document, fix: 'it was created, but the link email did not go. Use "Send New Link" on their Signing tab.', retry: false },
        suspended,
      }
    }
  }
  return { problem: null, suspended }
}

/** What to tell a manager about a step that threw. Provider and database text stays in the log. */
function failureProblem(document: string, error: unknown): NewStarterProblem {
  if (error instanceof SigningError && error.code.startsWith('template_')) {
    return { document, fix: error.message }
  }
  if (error instanceof SigningError || error instanceof TemplateMergeError) {
    const message = error instanceof TemplateMergeError ? `it needs details that are missing: ${error.missingFields.join(', ')}.` : error.message
    return { document, fix: message }
  }
  console.error(`[new starter documents] ${document} failed:`, getErrorMessage(error))
  return { document, fix: 'something went wrong sending it, so it was not sent. The app tries again tomorrow.' }
}

async function recordAutomaticSend(
  kind: SigningKind,
  employeeId: string,
  result: CreateSigningRequestResult,
  sender: SigningStaffUser | null,
  trigger: string
): Promise<void> {
  try {
    await logAuditEvent({
      ...(sender ? { user_id: sender.id, user_email: sender.email ?? undefined } : {}),
      operation_type: 'send',
      resource_type: 'signing_document',
      resource_id: result.documentId,
      operation_status: 'success',
      additional_info: { kind, employee_id: employeeId, version: result.version, automatic: true, trigger },
    })
  } catch (error) {
    console.error('[new starter documents] Could not write the audit row:', getErrorMessage(error))
  }
}

const OPT_OUT_LABEL = '48-hour week opt-out'
const ALCOHOL_LABEL = 'Alcohol sales authorisation'
const AGREEMENT_LABEL = 'Worker agreement'
const HANDBOOK_LABEL = 'Staff handbook and privacy notice'

/**
 * The two documents a worker gets on turning 18, or on arriving already 18: the 48-hour opt-out
 * (issued by Peter) and the alcohol sales authorisation (in Billy's name). Skips what they already
 * have in any state but voided, and does nothing for someone under 18 on `today`. Never throws.
 */
export async function issueAdultDocuments(
  employee: StaffEmployee,
  options: { trigger: string; today?: string; held?: Set<string> } = { trigger: 'unknown' }
): Promise<{ results: NewStarterDocumentResult[]; problems: NewStarterProblem[]; optOutPending?: OptOutPendingPerson }> {
  const results: NewStarterDocumentResult[] = []
  let optOutPending: OptOutPendingPerson | undefined
  const problems: NewStarterProblem[] = []
  const today = options.today ?? getTodayIsoDate()
  if (!isEighteenOrOver(employee.date_of_birth, today)) {
    // Under 18, or no date of birth to judge by (the agreement step says what is missing).
    results.push({ kind: 'working_time_opt_out', outcome: 'not_applicable' }, { kind: 'alcohol_sales_authorisation', outcome: 'not_applicable' })
    return { results, problems }
  }

  let held: Set<string>
  try {
    held = options.held ?? (await kindsAlreadyHeld(employee.employee_id, ['working_time_opt_out', 'alcohol_sales_authorisation']))
  } catch (error) {
    problems.push(failureProblem(`${OPT_OUT_LABEL} and ${ALCOHOL_LABEL.toLowerCase()}`, error))
    results.push({ kind: 'working_time_opt_out', outcome: 'failed' }, { kind: 'alcohol_sales_authorisation', outcome: 'failed' })
    return { results, problems }
  }

  // 48-hour opt-out, issued by Peter. A free choice: the worker can decline on the signing page.
  if (held.has('working_time_opt_out')) {
    results.push({ kind: 'working_time_opt_out', outcome: 'already' })
  } else {
    try {
      const peter = await getCompanySignatory()
      if (!peter) {
        problems.push({ document: OPT_OUT_LABEL, fix: 'Peter Pitcher\'s login could not be found, so it was not sent.' })
        results.push({ kind: 'working_time_opt_out', outcome: 'blocked' })
      } else {
        const name = employeeName(employee)
        if (!name) throw new SigningError('name_missing', 'Add their name to their record first.')
        const result = await sendTemplateSigningRequest({
          kind: 'working_time_opt_out',
          slug: SINGLE_TEMPLATE_SLUGS.working_time_opt_out,
          subjectId: employee.employee_id,
          mergeValues: { worker_name: name },
          parties: [workerParty(employee)],
          user: peter,
          summary: 'This is your choice. It asks whether you agree to give up the 48-hour average weekly limit. You can say no.',
          subtitle: `Prepared for ${name}`,
        })
        await recordAutomaticSend('working_time_opt_out', employee.employee_id, result, peter, options.trigger)
        const delivery = deliveryProblem(OPT_OUT_LABEL, result)
        if (delivery.problem) problems.push(delivery.problem)
        results.push({ kind: 'working_time_opt_out', outcome: delivery.suspended ? 'suspended' : 'sent' })
      }
    } catch (error) {
      if (isTemplateUnavailable(error)) {
        // Nothing was created, so the next daily run tries again by itself.
        optOutPending = { employeeId: employee.employee_id, name: employeeName(employee) || employee.employee_id }
        results.push({ kind: 'working_time_opt_out', outcome: 'template_pending' })
      } else {
        problems.push(failureProblem(OPT_OUT_LABEL, error))
        results.push({ kind: 'working_time_opt_out', outcome: 'failed' })
      }
    }
  }

  // Alcohol sales authorisation, in Billy Summers's name under his standing authorisation.
  if (held.has('alcohol_sales_authorisation')) {
    results.push({ kind: 'alcohol_sales_authorisation', outcome: 'already' })
  } else {
    try {
      const billy = await getDpsSignatory()
      if (!billy) {
        problems.push({ document: ALCOHOL_LABEL, fix: 'Billy Summers\'s login could not be found, so it was not sent.' })
        results.push({ kind: 'alcohol_sales_authorisation', outcome: 'blocked' })
      } else {
        const issued = await issueAlcoholAuthorisation({ employee, sender: billy })
        if (issued.status === 'refused') {
          problems.push({ document: ALCOHOL_LABEL, fix: issued.error })
          results.push({ kind: 'alcohol_sales_authorisation', outcome: 'blocked' })
        } else {
          await recordAutomaticSend('alcohol_sales_authorisation', employee.employee_id, issued.result, billy, options.trigger)
          const delivery = deliveryProblem(ALCOHOL_LABEL, issued.result)
          if (delivery.problem) problems.push(delivery.problem)
          results.push({ kind: 'alcohol_sales_authorisation', outcome: delivery.suspended ? 'suspended' : 'sent' })
        }
      }
    } catch (error) {
      problems.push(failureProblem(ALCOHOL_LABEL, error))
      results.push({ kind: 'alcohol_sales_authorisation', outcome: 'failed' })
    }
  }
  return { results, problems, ...(optOutPending ? { optOutPending } : {}) }
}

/**
 * Send a new starter everything they are due and have not got: agreement (Peter), handbook, then
 * for 18 and over the opt-out and the alcohol authorisation. Idempotent: run twice, one document
 * each. Never throws for one document failing; returns what happened. Sends no manager email:
 * `runNewStarterDocuments` does that.
 */
export async function issueNewStarterDocuments(employeeId: string, options: { now?: Date } = {}): Promise<NewStarterIssueRun> {
  const run: NewStarterIssueRun = { employeeId, considered: false, results: [], problems: [] }
  const employee = await loadStaffEmployee(employeeId)
  if (!employee || hasLeft(employee)) return run
  run.considered = true
  const today = toLocalIsoDate(options.now ?? new Date())

  const held = await kindsAlreadyHeld(employeeId, ['employment_agreement', 'working_time_opt_out', 'alcohol_sales_authorisation'])

  // 1. The agreement, signed for the business by Peter.
  if (held.has('employment_agreement')) {
    run.results.push({ kind: 'employment_agreement', outcome: 'already' })
  } else {
    try {
      const peter = await getCompanySignatory()
      if (!peter) {
        run.problems.push({ document: AGREEMENT_LABEL, fix: 'Peter Pitcher\'s login could not be found, so it was not sent.' })
        run.results.push({ kind: 'employment_agreement', outcome: 'blocked' })
      } else {
        const issued = await issueEmploymentAgreement({ employee, sender: peter, rateClient: createAdminClient() })
        if (issued.status === 'refused') {
          run.results.push({ kind: 'employment_agreement', outcome: 'blocked' })
          if (issued.needsGuardian) {
            run.problems.push({
              document: AGREEMENT_LABEL,
              fix: 'they are under 18, so a parent or guardian signs too, and their record has no parent or guardian name and email. Add them on their employee page (Personal Details) and the app sends the agreement the next morning.',
            })
          } else if (issued.missing.length > 0) {
            run.problems.push({ document: AGREEMENT_LABEL, fix: `add these to their record: ${issued.missing.join('; ')}.` })
          } else {
            run.problems.push({ document: AGREEMENT_LABEL, fix: issued.error })
          }
        } else {
          await recordAutomaticSend('employment_agreement', employeeId, issued.result, peter, 'new_starter')
          const delivery = deliveryProblem(AGREEMENT_LABEL, issued.result)
          if (delivery.problem) run.problems.push(delivery.problem)
          run.results.push({ kind: 'employment_agreement', outcome: delivery.suspended ? 'suspended' : 'sent' })
        }
      }
    } catch (error) {
      run.problems.push(failureProblem(AGREEMENT_LABEL, error))
      run.results.push({ kind: 'employment_agreement', outcome: 'failed' })
    }
  }

  // 2. The staff handbook and privacy notice. Skipped when one is waiting or was made this year.
  try {
    const outcome = await issueStaffHandbook({ employee, sender: null, onlyIfNone: true })
    if (outcome.status === 'skipped') {
      run.results.push({ kind: 'staff_handbook', outcome: 'already' })
    } else {
      await recordAutomaticSend('staff_handbook', employeeId, outcome.result, null, 'new_starter')
      const delivery = deliveryProblem(HANDBOOK_LABEL, outcome.result)
      if (delivery.problem) run.problems.push(delivery.problem)
      run.results.push({ kind: 'staff_handbook', outcome: delivery.suspended ? 'suspended' : 'sent' })
    }
  } catch (error) {
    run.problems.push(failureProblem(HANDBOOK_LABEL, error))
    run.results.push({ kind: 'staff_handbook', outcome: 'failed' })
  }

  // 3. Opt-out and alcohol authorisation, for 18 and over.
  const adult = await issueAdultDocuments(employee, { trigger: 'new_starter', today, held })
  run.results.push(...adult.results)
  run.problems.push(...adult.problems)
  if (adult.optOutPending) run.optOutPending = adult.optOutPending
  return run
}

export interface NewStarterNoticeRun extends NewStarterIssueRun {
  /** The manager mailbox was emailed about what is blocked. */
  managerEmailed: boolean
  /** Set when the manager email should have gone and did not (not a repeat, not a kill switch). */
  managerEmailFailure?: string
}

/**
 * `issueNewStarterDocuments`, then tell the manager mailbox what is blocked: naming the exact
 * fields and the employee page link, at most once a day per person. A throw from the issue step
 * itself (a failed read) is also reported, never swallowed: a starter's submission must never fail
 * because of this, and it must never fail silently either.
 */
export async function runNewStarterDocuments(employeeId: string, options: { now?: Date } = {}): Promise<NewStarterNoticeRun> {
  let run: NewStarterIssueRun
  try {
    run = await issueNewStarterDocuments(employeeId, options)
  } catch (error) {
    console.error('[new starter documents] Could not issue the documents:', getErrorMessage(error))
    run = {
      employeeId,
      considered: true,
      results: [],
      problems: [{ document: 'All their documents', fix: 'something went wrong, so none could be sent. The app tries again tomorrow.' }],
    }
  }
  let managerEmailed = false
  let managerEmailFailure: string | undefined
  if (run.considered && run.problems.length > 0) {
    let name = employeeId
    try {
      const employee = await loadStaffEmployee(employeeId)
      if (employee) name = employeeName(employee) || employee.email_address || employeeId
    } catch {
      // The id is enough to find them.
    }
    const outcome = await sendManagerNotice({
      email: buildNewStarterProblemsEmail({
        employeeName: name,
        problems: run.problems,
        employeeUrl: `${getAppUrl()}/employees/${employeeId}`,
      }),
      onceKey: `new-starter-docs:${employeeId}:${toLocalIsoDate(options.now ?? new Date())}`,
      ttlHours: 30,
      metadata: { employee_id: employeeId, problems: run.problems.length },
    })
    managerEmailed = outcome.sent
    managerEmailFailure = noticeFailure(outcome) ?? undefined
  }
  return { ...run, managerEmailed, ...(managerEmailFailure ? { managerEmailFailure } : {}) }
}

/** Where the daily job starts: people who finished onboarding on or after the automation date. */
export const NEW_STARTER_BATCH_SIZE = 10
export const NEW_STARTER_TIME_BUDGET_MS = 240_000

export interface NewStarterSweepRun {
  considered: number
  documentsSent: number
  /** People with something still blocked after this run. */
  stillBlocked: number
  managerEmails: number
  /** Left to tomorrow because the time budget ran out. */
  notAttempted: number
  /** People not yet offered the opt-out because its template is not available. */
  optOutPending: OptOutPendingPerson[]
  errors: string[]
}

/**
 * The daily retry for new starters (Decision 2): everyone who finished onboarding on or after
 * NEW_STARTER_AUTOMATION_FROM and still works here is run through `runNewStarterDocuments`. That
 * is idempotent, so a person who has everything costs a few reads and sends nothing. The agreement
 * goes the day after the record is complete; the manager is re-emailed at most once a day while
 * something is still blocked.
 */
export async function runNewStarterSweep(options: { now?: Date; timeBudgetMs?: number } = {}): Promise<NewStarterSweepRun> {
  const now = options.now ?? new Date()
  const run: NewStarterSweepRun = { considered: 0, documentsSent: 0, stillBlocked: 0, managerEmails: 0, notAttempted: 0, optOutPending: [], errors: [] }
  const started = Date.now()
  const budget = options.timeBudgetMs ?? NEW_STARTER_TIME_BUDGET_MS
  const admin = createAdminClient()
  const today = toLocalIsoDate(now)

  let starters: Array<Pick<StaffEmployee, 'employee_id' | 'status' | 'employment_end_date'>>
  try {
    starters = await fetchAllRows(
      (from, to) =>
        admin
          .from('employees')
          .select(`${STAFF_EMPLOYEE_COLUMNS}, onboarding_completed_at`)
          .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
          .gte('onboarding_completed_at', `${NEW_STARTER_AUTOMATION_FROM}T00:00:00.000Z`)
          .order('employee_id', { ascending: true })
          .range(from, to),
      { label: 'new starters for the daily documents job' }
    )
  } catch (error) {
    // Nothing was sent. The route answers 500, which emails the alert address.
    throw new Error(`Could not read who has finished onboarding: ${getErrorMessage(error)}`)
  }

  const todo = starters.filter((person) => !hasLeft(person, today))
  let done = 0
  outer: for (let offset = 0; offset < todo.length; offset += NEW_STARTER_BATCH_SIZE) {
    for (const person of todo.slice(offset, offset + NEW_STARTER_BATCH_SIZE)) {
      if (Date.now() - started > budget) {
        run.notAttempted = todo.length - done
        break outer
      }
      done += 1
      run.considered += 1
      try {
        const outcome = await runNewStarterDocuments(person.employee_id, { now })
        run.documentsSent += outcome.results.filter((item) => item.outcome === 'sent' || item.outcome === 'suspended').length
        if (outcome.problems.length > 0) run.stillBlocked += 1
        if (outcome.managerEmailed) run.managerEmails += 1
        if (outcome.optOutPending) run.optOutPending.push(outcome.optOutPending)
        if (outcome.managerEmailFailure) run.errors.push(`${person.employee_id}: manager email not sent: ${outcome.managerEmailFailure}`)
      } catch (error) {
        // The id only: no names or addresses in an alert.
        run.errors.push(`${person.employee_id}: ${getErrorMessage(error)}`)
      }
    }
  }
  return run
}

/**
 * Called by the onboarding completion, once the starter's profile is saved. Sends their documents
 * after the response (each one renders a PDF, which would hold the starter's final screen), and
 * never lets a failure reach the starter: a failure here must not undo or fail their submission,
 * and must not be silent either, so it emails the manager mailbox. The daily sweep re-runs the
 * whole of `runNewStarterDocuments`, so a run cut short (a timeout skips every catch) is picked up
 * the next morning. Never throws.
 */
export async function startNewStarterDocuments(employeeId: string): Promise<void> {
  const work = async (): Promise<void> => {
    try {
      await runNewStarterDocuments(employeeId)
    } catch (error) {
      console.error('[new starter documents] The send failed after onboarding completed:', getErrorMessage(error))
      await sendManagerNotice({
        email: buildNewStarterProblemsEmail({
          employeeName: employeeId,
          problems: [{ document: 'All their documents', fix: 'something went wrong, so they may not have been sent. The app tries again tomorrow.' }],
          employeeUrl: `${getAppUrl()}/employees/${employeeId}`,
        }),
        onceKey: `new-starter-docs:${employeeId}:${toLocalIsoDate(new Date())}`,
        ttlHours: 30,
        metadata: { employee_id: employeeId, stage: 'onboarding_completion' },
      }).catch(() => undefined)
    }
  }
  try {
    after(work)
  } catch {
    // Called outside a request (a script or a test): run it now rather than not at all.
    await work()
  }
}
