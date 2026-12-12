import { differenceInYears, parseISO } from 'date-fns'
import { formatDateInLondon, shiftIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
import { hasLeft } from '@/lib/employees/current-staff'
import { SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name'
import { getErrorMessage } from '@/lib/errors'
import { normalizePersonName } from '@/lib/names'
import { CONTRACT_LOGO_DATA_URI } from '@/lib/private-bookings/contract-logo'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { deriveFullName, deriveInitials } from '@/lib/worker-agreement'
import { generatePayChangeNoticeHTML, PAY_NOTICE_SLOTS } from './documents/pay-change-notice'
import { prepareSigningDocument } from './prepare'
import { PAY_CHANGE_NOTICE_TITLE, type PayChangeReason } from './pay-change-notice-wording'
import { createSigningRequest, type CreateSigningRequestResult, type SigningPartyInput } from './service'
import { datesBackFrom } from './staff-age'

/**
 * Pay change notices (owner decision 6, 12 December 2026): whenever a worker's hourly rate
 * changes, they are sent a written notice saying the old rate, the new rate, the date it starts
 * and that everything else in their agreement is unchanged.
 *
 * A rate changes when a manager saves a personal rate, when a new age band rate reaches its
 * effective date, or when the worker moves into another age band on a birthday. All three are
 * found the same way, by comparing the rate in force on the day before with the rate in force on
 * the day, using the same rules as the pay calculator (src/lib/rota/pay-calculator.ts): a
 * personal override wins, otherwise the active age band for their age on that day and its latest
 * rate effective on or before that day. A salaried worker has no hourly rate, so nothing is sent.
 *
 * Never invent a rate: a notice goes only when both rates are known and differ. The first rate
 * a person ever gets (no earlier rate to compare, or a date on or before their start date, which
 * their agreement already states) is not a change.
 *
 * Idempotent: each change is filed under its own series key `pay_change:<effective date>`, so
 * "already sent" is the existence of that document for that person, and two changes never replace
 * one another. Not a server action.
 */

/**
 * Only changes that take effect on or after this London date get a notice, so the first run after
 * release never sends a notice for a change that was already dealt with. Set to the release date.
 */
export const PAY_NOTICES_FROM = '2026-12-13'

/** How many London days back the daily job looks, so a missed run or a late entry is still caught. */
export const PAY_CHANGE_LOOKBACK_DAYS = 7

export interface PayEmployee {
  employee_id: string
  first_name: string | null
  last_name: string | null
  email_address: string | null
  date_of_birth: string | null
  employment_start_date: string | null
  status: string
  employment_end_date: string | null
}

interface RateBand {
  id: string
  label: string
  min_age: number
  max_age: number | null
}
interface BandRate {
  band_id: string
  hourly_rate: number
  effective_from: string
  /** The London date the row was entered, when known. */
  entered_on?: string | null
}
interface Override {
  employee_id: string
  hourly_rate: number
  effective_from: string
  /** The London date the row was entered, when known. */
  entered_on?: string | null
}

export interface PayData {
  salaried: Set<string>
  /** Per employee, newest effective date first. */
  overrides: Map<string, Override[]>
  bands: RateBand[]
  /** Per band, newest effective date first. */
  bandRates: Map<string, BandRate[]>
}

export interface ResolvedRate {
  rate: number
  source: 'override' | 'age_band'
  /** The override's start date, or the band id, to tell one change from another. */
  sourceKey: string
}

/** The rate in force for one person on one London date, or null when it cannot be known. */
export function resolveRateOn(data: PayData, person: Pick<PayEmployee, 'employee_id' | 'date_of_birth'>, date: string): ResolvedRate | null {
  if (data.salaried.has(person.employee_id)) return null
  const override = (data.overrides.get(person.employee_id) ?? []).find((item) => item.effective_from <= date)
  if (override) return { rate: override.hourly_rate, source: 'override', sourceKey: `override:${override.effective_from}` }
  if (!person.date_of_birth) return null
  const age = differenceInYears(parseISO(date), parseISO(person.date_of_birth))
  const band = data.bands.find((item) => age >= item.min_age && (item.max_age === null || age <= item.max_age))
  if (!band) return null
  const rate = (data.bandRates.get(band.id) ?? []).find((item) => item.effective_from <= date)
  if (!rate) return null
  return { rate: rate.hourly_rate, source: 'age_band', sourceKey: `band:${band.id}` }
}

export interface PayChange {
  employeeId: string
  /** The London date the new rate starts. */
  effectiveDate: string
  oldRate: number
  newRate: number
  reason: PayChangeReason
}

/**
 * The rate changes for one person on the given dates, oldest first. Only changes where both the
 * rate the day before and the rate on the day are known, they differ, and the day is after their
 * start date.
 */
export function findPayChanges(data: PayData, person: PayEmployee, dates: string[]): PayChange[] {
  const changes: PayChange[] = []
  for (const date of dates) {
    if (person.employment_start_date && date <= person.employment_start_date.slice(0, 10)) continue
    const before = shiftIsoDate(date, -1)
    if (!before) continue
    const previous = resolveRateOn(data, person, before)
    const current = resolveRateOn(data, person, date)
    if (!previous || !current) continue
    if (!(previous.rate > 0) || !(current.rate > 0) || previous.rate === current.rate) continue
    let reason: PayChangeReason
    if (previous.source === 'override' || current.source === 'override') reason = 'personal_rate'
    else if (previous.sourceKey !== current.sourceKey) reason = 'age_band_birthday'
    else reason = 'age_band_rate'
    changes.push({ employeeId: person.employee_id, effectiveDate: date, oldRate: previous.rate, newRate: current.rate, reason })
  }
  return changes
}

/** Everything the rate rules read, with the service role. A failed read throws: "could not find out" never reads as "no change". */
export async function loadPayData(employeeIds: string[]): Promise<PayData> {
  const admin = createAdminClient()
  const fail = (what: string, error: { message: string }): never => {
    throw new Error(`Could not read the ${what}: ${error.message}`)
  }
  const salaried = new Set<string>()
  const overrides = new Map<string, Override[]>()

  for (let index = 0; index < employeeIds.length; index += 100) {
    const batch = employeeIds.slice(index, index + 100)
    const [settings, rows] = await Promise.all([
      admin.from('employee_pay_settings').select('employee_id, pay_type').in('employee_id', batch),
      admin
        .from('employee_rate_overrides')
        .select('employee_id, hourly_rate, effective_from, created_at')
        .in('employee_id', batch)
        .order('effective_from', { ascending: false }),
    ])
    if (settings.error) fail('pay settings', settings.error)
    if (rows.error) fail('personal rates', rows.error)
    for (const row of (settings.data ?? []) as Array<{ employee_id: string; pay_type: string }>) {
      if (row.pay_type === 'salaried') salaried.add(row.employee_id)
    }
    for (const row of (rows.data ?? []) as Array<{ employee_id: string; hourly_rate: number | string; effective_from: string; created_at?: string | null }>) {
      const list = overrides.get(row.employee_id) ?? []
      list.push({ employee_id: row.employee_id, hourly_rate: Number(row.hourly_rate), effective_from: row.effective_from, entered_on: enteredOn(row.created_at) })
      overrides.set(row.employee_id, list)
    }
  }

  const bandsResult = await admin.from('pay_age_bands').select('id, label, min_age, max_age').eq('is_active', true)
  if (bandsResult.error) fail('pay age bands', bandsResult.error)
  const bands = (bandsResult.data ?? []) as RateBand[]
  const bandRates = new Map<string, BandRate[]>()
  if (bands.length > 0) {
    const ratesResult = await admin
      .from('pay_band_rates')
      .select('band_id, hourly_rate, effective_from, created_at')
      .in('band_id', bands.map((band) => band.id))
      .order('effective_from', { ascending: false })
    if (ratesResult.error) fail('pay band rates', ratesResult.error)
    for (const row of (ratesResult.data ?? []) as Array<{ band_id: string; hourly_rate: number | string; effective_from: string; created_at?: string | null }>) {
      const list = bandRates.get(row.band_id) ?? []
      list.push({ band_id: row.band_id, hourly_rate: Number(row.hourly_rate), effective_from: row.effective_from, entered_on: enteredOn(row.created_at) })
      bandRates.set(row.band_id, list)
    }
  }
  return { salaried, overrides, bands, bandRates }
}

/** The London date a row was entered, from its created_at timestamp. */
function enteredOn(createdAt: string | null | undefined): string | null {
  if (!createdAt) return null
  const date = new Date(createdAt)
  return Number.isNaN(date.getTime()) ? null : toLocalIsoDate(date)
}

/**
 * Start dates of rates entered late: a row entered within the window (on or after `windowStart`)
 * whose start date is already past and before the window. Without this, a rate entered more than
 * the lookback after it started (the 1 April rates typed in on 10 April) would never get a notice.
 */
export function lateEnteredEffectiveDates(data: PayData, windowStart: string, today: string): string[] {
  const found = new Set<string>()
  const rows: Array<{ effective_from: string; entered_on?: string | null }> = [
    ...[...data.overrides.values()].flat(),
    ...[...data.bandRates.values()].flat(),
  ]
  for (const row of rows) {
    if (!row.entered_on || row.entered_on < windowStart) continue
    const start = row.effective_from.slice(0, 10)
    if (start < windowStart && start <= today) found.add(start)
  }
  return [...found].sort()
}

/** The series key a change is filed under: one per person per effective date. */
export function payChangeSeriesKey(effectiveDate: string): string {
  return `pay_change:${effectiveDate}`
}

/**
 * Build and send one notice. Acknowledge only, no company signature, no sender (the app made it),
 * as the annual staff handbook is. The person is told by email where we hold one; with none, the
 * notice is still created and waits in the staff portal's My Documents.
 */
export async function issuePayChangeNotice(person: PayEmployee, change: PayChange): Promise<CreateSigningRequestResult> {
  const firstName = normalizePersonName(person.first_name) || person.first_name
  const lastName = normalizePersonName(person.last_name) || person.last_name
  const workerName = deriveFullName(firstName, lastName)
  if (!workerName.trim()) throw new Error('Add the employee\'s name to their record first.')
  const html = generatePayChangeNoticeHTML({
    year: change.effectiveDate.slice(0, 4),
    initials: deriveInitials(firstName, lastName),
    workerName,
    oldRate: change.oldRate,
    newRate: change.newRate,
    effectiveDate: change.effectiveDate,
    reason: change.reason,
    logoUrl: CONTRACT_LOGO_DATA_URI,
  })
  const parties: SigningPartyInput[] = [
    {
      role: 'worker',
      name: workerName,
      email: person.email_address,
      employeeId: person.employee_id,
      identityCheck: person.date_of_birth ? 'date_of_birth' : 'none',
    },
  ]
  const prepared = await prepareSigningDocument({
    source: { html, profile: 'a4_css_page', slots: PAY_NOTICE_SLOTS, hasInitials: false },
    mode: 'acknowledge',
    parties: parties.map((party) => ({ role: party.role, name: party.name })),
    sender: null,
  })
  return createSigningRequest({
    kind: 'pay_change_notice',
    subjectId: person.employee_id,
    title: PAY_CHANGE_NOTICE_TITLE,
    summary: `Your hourly rate changes from £${change.oldRate.toFixed(2)} to £${change.newRate.toFixed(2)} from ${formatDateInLondon(change.effectiveDate, { day: 'numeric', month: 'long', year: 'numeric' })}. Please read the notice and confirm you have.`,
    pdf: prepared.pdf,
    render: prepared.render,
    parties,
    createdBy: null,
    createdByName: 'The Anchor',
    createdByPosition: null,
    seriesKey: payChangeSeriesKey(change.effectiveDate),
    context: {
      effective_date: change.effectiveDate,
      old_rate: change.oldRate,
      new_rate: change.newRate,
      reason: change.reason,
    },
  })
}

export interface PayNoticeRun {
  londonDate: string
  considered: number
  changesFound: number
  sent: number
  /** Already had a notice for that change. */
  alreadySent: number
  /** Created, but the link email is switched off or did not go. */
  suspended: number
  failed: number
  notAttempted: number
  errors: string[]
}

export const PAY_NOTICE_TIME_BUDGET_MS = 240_000

/**
 * The daily pay change job. For everyone who still works here, finds rate changes taking effect
 * in the last `lookbackDays` London days (today included) and sends a notice for each one that
 * has none yet. Also used for the 18th birthday job's own pay notice: pass `onlyEmployeeIds`.
 */
export async function runPayChangeNotices(
  options: { now?: Date; lookbackDays?: number; timeBudgetMs?: number; onlyEmployeeIds?: string[] } = {}
): Promise<PayNoticeRun> {
  const now = options.now ?? new Date()
  const today = toLocalIsoDate(now)
  const run: PayNoticeRun = { londonDate: today, considered: 0, changesFound: 0, sent: 0, alreadySent: 0, suspended: 0, failed: 0, notAttempted: 0, errors: [] }
  const started = Date.now()
  const budget = options.timeBudgetMs ?? PAY_NOTICE_TIME_BUDGET_MS
  const windowDates = datesBackFrom(today, options.lookbackDays ?? PAY_CHANGE_LOOKBACK_DAYS)
  let dates = windowDates.filter((date) => date >= PAY_NOTICES_FROM)
  const admin = createAdminClient()

  let staff: PayEmployee[]
  let data: PayData
  let existing: Set<string>
  try {
    staff = (
      await fetchAllRows<PayEmployee>(
        (from, to) =>
          admin
            .from('employees')
            .select('employee_id, first_name, last_name, email_address, date_of_birth, employment_start_date, status, employment_end_date')
            .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
            .order('employee_id', { ascending: true })
            .range(from, to),
        { label: 'current staff for pay change notices' }
      )
    ).filter((person) => !hasLeft(person, today) && (!options.onlyEmployeeIds || options.onlyEmployeeIds.includes(person.employee_id)))
    data = await loadPayData(staff.map((person) => person.employee_id))
    const late = lateEnteredEffectiveDates(data, windowDates[0] ?? today, today).filter((date) => date >= PAY_NOTICES_FROM)
    dates = [...new Set([...late, ...dates])].sort()
    const seriesKeys = dates.map(payChangeSeriesKey)
    existing = new Set<string>()
    const docs = await fetchAllRows<{ subject_id: string; series_key: string }>(
      (from, to) =>
        admin
          .from('signing_documents')
          .select('subject_id, series_key')
          .eq('subject_type', 'employee')
          .eq('kind', 'pay_change_notice')
          .in('series_key', seriesKeys)
          .neq('status', 'voided')
          .order('id', { ascending: true })
          .range(from, to),
      { label: 'pay change notices already sent' }
    )
    for (const doc of docs) existing.add(`${doc.subject_id}:${doc.series_key}`)
  } catch (error) {
    // Nothing was sent. The route answers 500, which emails the alert address.
    throw new Error(`Could not work out who has a pay change: ${getErrorMessage(error)}`)
  }

  const todo: Array<{ person: PayEmployee; change: PayChange }> = []
  for (const person of staff) {
    run.considered += 1
    for (const change of findPayChanges(data, person, dates)) {
      run.changesFound += 1
      if (existing.has(`${person.employee_id}:${payChangeSeriesKey(change.effectiveDate)}`)) run.alreadySent += 1
      else todo.push({ person, change })
    }
  }

  let done = 0
  for (const { person, change } of todo) {
    if (Date.now() - started > budget) {
      run.notAttempted = todo.length - done
      break
    }
    done += 1
    try {
      const result = await issuePayChangeNotice(person, change)
      const failedDelivery = result.deliveries.find((item) => item.email_status === 'failed')
      if (failedDelivery?.code === 'email_suspended') run.suspended += 1
      else if (failedDelivery) {
        run.failed += 1
        run.errors.push(`${person.employee_id}: link email did not go${failedDelivery.uncertain === false ? '' : ' (it may have)'}`)
      } else run.sent += 1
    } catch (error) {
      run.failed += 1
      run.errors.push(`${person.employee_id}: ${getErrorMessage(error)}`)
    }
  }
  return run
}
