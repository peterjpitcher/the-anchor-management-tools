import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/email/emailService'
import { currentEmailSuspensionReason, type EmailSuspensionReason } from '@/lib/email/suspension'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { getAppUrl } from '@/lib/env'
import { classifySend, type SendClass, type SendOutcome } from '@/lib/training/daily-job'
import { isCurrentStaff } from './current-staff'
import { displayName } from './display-name'
import {
  RIGHT_TO_WORK_MANAGER_EMAIL,
  dueWarningDay,
  daysUntilExpiry,
  evaluateRightToWork,
  isRightToWorkBlocked,
  type RightToWorkRecord,
  type RightToWorkWarningDay,
} from './right-to-work'
import { readRightToWorkEnforceSetting, RIGHT_TO_WORK_PERSON_COLUMNS, type RightToWorkPersonRow } from './right-to-work-loader'
import {
  buildExpiryWarningsEmail,
  buildMissingChecksEmail,
  type ExpiryWarningItem,
  type MissingCheckItem,
  type RightToWorkEmail,
} from './right-to-work-emails'

/**
 * The daily right to work job (owner decision, 12 December 2026), run by
 * /api/cron/right-to-work-daily. It emails the manager inbox:
 *
 *   1. one list of current staff with no valid recorded check, once per London day, only when the
 *      list is not empty;
 *   2. warnings for time-limited documents, at 60, 30 and 7 days before the permission ends (follow_up_date) and on the
 *      expiry date itself, one email batching everyone due that day, only when someone is due.
 *
 * "Current staff" is the app's one rule (isCurrentStaff). Someone whose last working day falls
 * before their document expires needs no warning, as in Insights.
 *
 * THE LEDGER IS THE IDEMPOTENCY. Every email claims its keys in `right_to_work_notices` BEFORE the
 * send (a held claim means it was done). After the send: accepted keeps the claims, marked sent;
 * uncertain (the provider may have it, or the send threw) keeps them, marked uncertain, reports it
 * and never resends; suspended by a kill switch or definitely refused releases them so the next run
 * tries again. The expiry key carries the expiry date and the threshold, so a renewed document
 * warns again, and the smallest threshold reached is the one due, so a run that missed a day sends
 * the warning the next day rather than losing it.
 *
 * Nothing is claimed or sent while SUSPEND_ALL_EMAIL or SUSPEND_ALL_COMMS is on. The send is never
 * retried automatically. Server only.
 */

type AdminClient = ReturnType<typeof createAdminClient>
type SendResult = Awaited<ReturnType<typeof sendEmail>>

export interface RightToWorkDailyResult {
  today: string
  suspended: EmailSuspensionReason
  /** Current staff with no valid check. */
  missing: number
  /** Expiry warnings due today, before the ledger. */
  warningsDue: number
  missingEmailSent: boolean
  expiryEmailSent: boolean
  /** Items in emails that went out (or may have). */
  warningsSent: number
  /** Emails that may have reached the inbox without a confirmation: checked by a person, never resent. */
  uncertain: number
  /** Emails refused or failed: counted, and the run answers 207 so the failure alert goes. */
  failed: number
  /** Claims that were already held: done by an earlier run. */
  alreadyDone: number
  errors: string[]
}

export interface RightToWorkDailyDeps {
  admin: () => AdminClient
  today: () => string
  suspensionReason: () => EmailSuspensionReason
  appUrl: () => string
  managerEmail: () => string
  sendEmail: (options: Parameters<typeof sendEmail>[0]) => Promise<SendResult>
}

const defaultDeps: RightToWorkDailyDeps = {
  admin: () => createAdminClient(),
  today: () => getTodayIsoDate(),
  suspensionReason: () => currentEmailSuspensionReason(),
  appUrl: () => getAppUrl(),
  managerEmail: () => RIGHT_TO_WORK_MANAGER_EMAIL,
  sendEmail: (options) => sendEmail(options),
}

interface Claim {
  key: string
  kind: 'missing_daily' | 'expiry'
  employeeId: string | null
  detail: Record<string, unknown>
}

export function missingClaimKey(today: string): string {
  return `missing:${today}`
}

export function expiryClaimKey(employeeId: string, expiresOn: string, threshold: RightToWorkWarningDay): string {
  return `expiry:${employeeId}:${expiresOn}:${threshold}`
}

/** Claims a key. 'held' means an earlier run has it; 'error' means the ledger could not be written. */
async function claim(admin: AdminClient, today: string, item: Claim): Promise<'claimed' | 'held' | 'error'> {
  const { error } = await admin.from('right_to_work_notices').insert({
    kind: item.kind,
    claim_key: item.key,
    employee_id: item.employeeId,
    london_date: today,
    status: 'claimed',
    detail: item.detail as never,
  })
  if (!error) return 'claimed'
  if (error.code === '23505') return 'held'
  console.error('[right-to-work-daily] Could not write a claim:', { code: error.code, message: error.message })
  return 'error'
}

async function setStatus(admin: AdminClient, keys: string[], status: 'sent' | 'uncertain'): Promise<void> {
  if (keys.length === 0) return
  const { error } = await admin
    .from('right_to_work_notices')
    .update({ status, updated_at: new Date().toISOString() })
    .in('claim_key', keys)
  if (error) console.error('[right-to-work-daily] Could not mark claims:', { code: error.code, message: error.message })
}

async function release(admin: AdminClient, keys: string[]): Promise<void> {
  if (keys.length === 0) return
  const { error } = await admin.from('right_to_work_notices').delete().in('claim_key', keys)
  if (error) console.error('[right-to-work-daily] Could not release claims:', { code: error.code, message: error.message })
}

export async function runRightToWorkDaily(overrides: Partial<RightToWorkDailyDeps> = {}): Promise<RightToWorkDailyResult> {
  const deps = { ...defaultDeps, ...overrides }
  const admin = deps.admin()
  const today = deps.today()
  const result: RightToWorkDailyResult = {
    today,
    suspended: deps.suspensionReason(),
    missing: 0,
    warningsDue: 0,
    missingEmailSent: false,
    expiryEmailSent: false,
    warningsSent: 0,
    uncertain: 0,
    failed: 0,
    alreadyDone: 0,
    errors: [],
  }

  // Read who works here and what their checks say. A failed read throws: the route answers 500
  // and withCronRun alerts, rather than the job quietly reporting "nobody is missing".
  const { data: employees, error: employeesError } = await admin
    .from('employees')
    .select(RIGHT_TO_WORK_PERSON_COLUMNS)
    .in('status', ['Active', 'Started Separation'])
  if (employeesError) throw new Error(`Could not read employees: ${employeesError.message}`)
  const staff = ((employees ?? []) as RightToWorkPersonRow[]).filter((person) => isCurrentStaff(person, today))

  const { data: records, error: recordsError } = await admin
    .from('employee_right_to_work')
    .select('employee_id, check_method, verification_date, follow_up_date')
  if (recordsError) throw new Error(`Could not read right to work records: ${recordsError.message}`)
  const recordBy = new Map<string, RightToWorkRecord>()
  for (const row of (records ?? []) as Array<RightToWorkRecord & { employee_id: string }>) {
    recordBy.set(row.employee_id, {
      check_method: row.check_method,
      verification_date: row.verification_date,
      follow_up_date: row.follow_up_date,
    })
  }

  // The switch: unreadable counts as off, which only affects the "cannot be rostered" wording.
  const enforce = (await readRightToWorkEnforceSetting(admin)).enabled

  const missingItems: MissingCheckItem[] = []
  const warningItems: ExpiryWarningItem[] = []
  for (const person of staff) {
    const record = recordBy.get(person.employee_id) ?? null
    const status = evaluateRightToWork(record, today)
    const name = displayName(person, 'Unnamed employee')
    if (status.state !== 'valid') {
      missingItems.push({
        employeeId: person.employee_id,
        name,
        reason: status.state === 'missing' ? 'no_record' : status.state === 'no_method' ? 'no_method' : 'expired',
        ...(status.state === 'expired' ? { expiredOn: status.expiredOn } : {}),
        blocked: isRightToWorkBlocked(
          { onboarding_completed_at: person.onboarding_completed_at, created_at: person.created_at, record },
          { today, enforceForEveryone: enforce },
        ),
      })
      continue
    }
    const expiry = status.expiresOn
    if (!expiry) continue
    // Leaving before the document expires needs no recheck.
    if (person.employment_end_date && person.employment_end_date.slice(0, 10) < expiry) continue
    const threshold = dueWarningDay(expiry, today)
    if (threshold === null) continue
    warningItems.push({
      employeeId: person.employee_id,
      name,
      expiresOn: expiry,
      daysLeft: daysUntilExpiry(expiry, today),
      threshold,
    })
  }
  result.missing = missingItems.length
  result.warningsDue = warningItems.length

  // A kill switch holds everything: nothing is claimed, so the next run after it is lifted sends.
  if (result.suspended) return result

  const send = async (email: RightToWorkEmail, commType: string, metadata: Record<string, unknown>): Promise<SendClass> => {
    let outcome: SendOutcome | null = null
    try {
      // Never retried here: a send that threw may have gone.
      outcome = await deps.sendEmail({
        to: deps.managerEmail(),
        subject: email.subject,
        html: email.html,
        text: email.text,
        commType,
        metadata,
      })
    } catch {
      outcome = null
    }
    return classifySend(outcome)
  }

  // After a send: sent keeps the claims, uncertain keeps and reports them, anything else releases.
  const settle = async (outcome: SendClass, keys: string[], what: string): Promise<boolean> => {
    if (outcome === 'sent') {
      await setStatus(admin, keys, 'sent')
      return true
    }
    if (outcome === 'uncertain') {
      await setStatus(admin, keys, 'uncertain')
      result.uncertain += 1
      result.errors.push(`The ${what} email may have reached the inbox but was not confirmed. It will not be sent again; check the inbox.`)
      return true
    }
    await release(admin, keys)
    if (outcome !== 'suspended') {
      result.failed += 1
      result.errors.push(`The ${what} email was refused or could not be sent. It will be tried again at the next run.`)
    }
    return false
  }

  // 1. The daily list.
  if (missingItems.length > 0) {
    const key = missingClaimKey(today)
    const claimed = await claim(admin, today, { key, kind: 'missing_daily', employeeId: null, detail: { people: missingItems.length } })
    if (claimed === 'held') result.alreadyDone += 1
    else if (claimed === 'error') {
      result.failed += 1
      result.errors.push('The daily list could not be claimed, so it was not sent.')
    } else {
      const email = buildMissingChecksEmail({ items: missingItems, today, appUrl: deps.appUrl() })
      const outcome = await send(email, 'right_to_work_missing_daily', { people: missingItems.length })
      result.missingEmailSent = await settle(outcome, [key], 'daily list')
    }
  }

  // 2. The expiry warnings: claim each (person, expiry date, threshold), send what was newly claimed.
  if (warningItems.length > 0) {
    const claimedItems: ExpiryWarningItem[] = []
    for (const item of warningItems) {
      const key = expiryClaimKey(item.employeeId, item.expiresOn, item.threshold)
      const claimed = await claim(admin, today, {
        key,
        kind: 'expiry',
        employeeId: item.employeeId,
        detail: { expiresOn: item.expiresOn, threshold: item.threshold },
      })
      if (claimed === 'claimed') claimedItems.push(item)
      else if (claimed === 'held') result.alreadyDone += 1
      else {
        result.failed += 1
        result.errors.push('An expiry warning could not be claimed, so it was not sent.')
      }
    }
    if (claimedItems.length > 0) {
      const keys = claimedItems.map((item) => expiryClaimKey(item.employeeId, item.expiresOn, item.threshold))
      const email = buildExpiryWarningsEmail({ items: claimedItems, today, appUrl: deps.appUrl() })
      const outcome = await send(email, 'right_to_work_expiry', { people: claimedItems.length })
      result.expiryEmailSent = await settle(outcome, keys, 'expiry warning')
      if (result.expiryEmailSent) result.warningsSent = claimedItems.length
    }
  }

  return result
}
