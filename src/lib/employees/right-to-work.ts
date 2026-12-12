import { toLocalIsoDate } from '@/lib/dateUtils'

/**
 * The right to work rule (owner decision, 12 December 2026): nobody works without a recorded
 * right to work check, and nobody's time-limited permission runs out unnoticed.
 *
 * Pure functions only, so the rota, the clock-in, the daily job and the screens all read one
 * rule. The database reads are in src/lib/employees/right-to-work-loader.ts.
 *
 * A VALID CHECK is a row in `employee_right_to_work` with a check method (manual, online or
 * digital) and a verification date, whose follow-up date, when it has one, has not passed.
 * `follow_up_date` is where a time-limited permission to work ends (a share code, an eVisa). It
 * is NOT `document_expiry_date`, which is the passport's own expiry: a British citizen with an
 * expired British passport still has a valid check (owner, 12 December 2026). The permission is
 * still valid on its end date and lapsed from the day after. A row with no method does not count: it is a record that
 * a document was noted, not that a check was done.
 *
 * BLOCKED means "may not be put on the rota or clock in". It applies only to someone with no
 * valid check AND (they are a new starter, meaning they finished onboarding on or after the day
 * this shipped, OR the owner has switched on enforcement for everyone). Existing staff without a
 * check are not blocked: they are listed on the daily manager email until it is recorded.
 */

/**
 * The first London date on which the gate applies to new starters. Someone whose onboarding
 * finished on or after this date, with no valid check, is blocked. Change it here, and only
 * here, if the release goes out on another day.
 */
export const RIGHT_TO_WORK_GATE_START_DATE = '2026-12-13'

/** The shared manager mailbox: the daily list and the expiry warnings go here. */
export const RIGHT_TO_WORK_MANAGER_EMAIL = 'manager@the-anchor.pub'

/** Days before expiry at which a warning goes (0 is the expiry date itself). Largest first. */
export const RIGHT_TO_WORK_WARNING_DAYS = [60, 30, 7, 0] as const
export type RightToWorkWarningDay = (typeof RIGHT_TO_WORK_WARNING_DAYS)[number]

/** The columns of `employee_right_to_work` the rule reads. */
export interface RightToWorkRecord {
  check_method: string | null
  verification_date: string | null
  follow_up_date: string | null
}

export type RightToWorkStatus =
  | { state: 'valid'; expiresOn: string | null }
  | { state: 'missing' }
  | { state: 'no_method' }
  | { state: 'expired'; expiredOn: string }

const CHECK_METHODS: readonly string[] = ['manual', 'online', 'digital']

function dateOnly(value: string | null | undefined): string | null {
  const text = (value ?? '').trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}

/** What the record says on `today` (a London date, YYYY-MM-DD). */
export function evaluateRightToWork(record: RightToWorkRecord | null | undefined, today: string): RightToWorkStatus {
  if (!record) return { state: 'missing' }
  const method = (record.check_method ?? '').trim()
  if (!CHECK_METHODS.includes(method) || !dateOnly(record.verification_date)) return { state: 'no_method' }
  const expiry = dateOnly(record.follow_up_date)
  if (expiry && expiry < today) return { state: 'expired', expiredOn: expiry }
  return { state: 'valid', expiresOn: expiry }
}

export function hasValidRightToWork(record: RightToWorkRecord | null | undefined, today: string): boolean {
  return evaluateRightToWork(record, today).state === 'valid'
}

/**
 * Whether the gate applies to this person as a new starter: onboarding finished (or, with no
 * completion stamp because a manager created them directly, the record was created) on or after
 * the gate start. No dates at all means an existing person, never a new starter.
 */
export function isGatedNewStarter(
  person: { onboarding_completed_at?: string | null; created_at?: string | null },
  gateStartDate: string = RIGHT_TO_WORK_GATE_START_DATE,
): boolean {
  const stamp = person.onboarding_completed_at || person.created_at || null
  if (!stamp) return false
  const parsed = new Date(stamp)
  if (Number.isNaN(parsed.getTime())) return false
  return toLocalIsoDate(parsed) >= gateStartDate
}

export interface RightToWorkSubject {
  onboarding_completed_at?: string | null
  created_at?: string | null
  record: RightToWorkRecord | null | undefined
}

/** True when this person may not be rostered or clock in. */
export function isRightToWorkBlocked(
  subject: RightToWorkSubject,
  options: { today: string; enforceForEveryone: boolean },
): boolean {
  if (hasValidRightToWork(subject.record, options.today)) return false
  return options.enforceForEveryone || isGatedNewStarter(subject)
}

/** Whole days from `today` to `expiry`, both YYYY-MM-DD. Negative once lapsed. */
export function daysUntilExpiry(expiry: string, today: string): number {
  const from = Date.parse(`${today}T00:00:00Z`)
  const to = Date.parse(`${expiry}T00:00:00Z`)
  return Math.round((to - from) / 86_400_000)
}

/**
 * The warning that is due for a document expiring on `expiry`, or null. It is the smallest
 * threshold the document has reached (60, 30, 7, 0), so a run that missed a day still sends the
 * warning the next day rather than losing it, and only the latest threshold is ever due. A
 * document already lapsed is not a warning: it shows on the daily list of people with no valid
 * check instead.
 */
export function dueWarningDay(expiry: string, today: string): RightToWorkWarningDay | null {
  const days = daysUntilExpiry(expiry, today)
  if (days < 0) return null
  const reached = RIGHT_TO_WORK_WARNING_DAYS.filter((threshold) => days <= threshold)
  if (reached.length === 0) return null
  return reached[reached.length - 1]
}

/** The refusal shown to a manager, in the words the owner asked for. */
export function rightToWorkRefusalMessage(name: string): string {
  return `No right to work check recorded for ${name}. Record it on their employee page first.`
}

/** The refusal for several people at once (a publish). */
export function rightToWorkPublishRefusalMessage(names: string[]): string {
  const sorted = [...names].sort()
  if (sorted.length === 1) return rightToWorkRefusalMessage(sorted[0])
  return `No right to work check recorded for ${sorted.join(', ')}. Record it on their employee pages first.`
}

/** What the kiosk and the till show. Plain, and nothing about why. */
export const RIGHT_TO_WORK_KIOSK_MESSAGE = 'You cannot clock in yet. Please see a manager.'
