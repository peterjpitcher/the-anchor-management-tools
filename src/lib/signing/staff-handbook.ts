import { getTodayIsoDate, parseLondonDateTimeLocal } from '@/lib/dateUtils'
import { normalizePersonName } from '@/lib/names'
import { CONTRACT_LOGO_DATA_URI } from '@/lib/private-bookings/contract-logo'
import { createAdminClient } from '@/lib/supabase/admin'
import { deriveFullName, deriveInitials } from '@/lib/worker-agreement'
import { generateStaffHandbookHTML, STAFF_HANDBOOK_EDITION, STAFF_HANDBOOK_SLOTS } from './documents/staff-handbook'
import { prepareSigningDocument } from './prepare'
import { createSigningRequest, type CreateSigningRequestResult, type SigningPartyInput } from './service'
import { SIGNING_OPEN_STATUSES } from './types'
import { STAFF_HANDBOOK_TITLE } from './staff-handbook-wording'

/**
 * Issuing the staff handbook: the one build-and-send used by the Signing tab button, the new
 * starter hook and the 1 January job. Not a server action (no 'use server'), so none of this is
 * callable from a browser or MCP: the permission check lives in the thin action that calls it
 * (src/app/actions/signing-staff.ts), and the job is authorised by the cron secret.
 */

export interface HandbookEmployee {
  employee_id: string
  first_name: string | null
  last_name: string | null
  email_address: string | null
  date_of_birth: string | null
}

export interface HandbookSender {
  id: string
  name: string
  position?: string | null
}

/** Start of the London calendar year, as an instant, and the start of the next one. */
export function londonYearBounds(year: number): { start: string; end: string } {
  const start = parseLondonDateTimeLocal(`${year}-01-01T00:00:00`)
  const end = parseLondonDateTimeLocal(`${year + 1}-01-01T00:00:00`)
  if (!start || !end) throw new Error(`Could not work out the London year ${year}`)
  return { start: start.toISOString(), end: end.toISOString() }
}

/** The London calendar year of an instant. */
export function londonYearOf(now: Date): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric' }).format(now))
}

/**
 * Employees who already have a staff handbook created in this London year, in any state except
 * voided. A failed read throws: "could not find out" must never read as "nobody has one", or
 * everyone would be sent a second copy.
 */
export async function employeesWithHandbookInYear(year: number): Promise<Set<string>> {
  const { start, end } = londonYearBounds(year)
  const admin = createAdminClient()
  const ids = new Set<string>()
  const pageSize = 1000
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await admin
      .from('signing_documents')
      .select('subject_id')
      .eq('subject_type', 'employee')
      .eq('kind', 'staff_handbook')
      .neq('status', 'voided')
      .gte('created_at', start)
      .lt('created_at', end)
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1)
    if (error) throw new Error(`Could not check who has this year's staff handbook: ${error.message}`)
    const rows = (data ?? []) as Array<{ subject_id: string }>
    for (const row of rows) ids.add(row.subject_id)
    if (rows.length < pageSize) break
  }
  return ids
}

/** Is a handbook already waiting to be confirmed for this person? Throws on a failed read. */
export async function hasOpenStaffHandbook(employeeId: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from('signing_documents')
    .select('id')
    .eq('subject_type', 'employee')
    .eq('subject_id', employeeId)
    .eq('kind', 'staff_handbook')
    .in('status', [...SIGNING_OPEN_STATUSES])
    .limit(1)
  if (error) throw new Error(`Could not check for an existing staff handbook: ${error.message}`)
  return (data ?? []).length > 0
}

export type IssueHandbookOutcome =
  | { status: 'sent'; result: CreateSigningRequestResult }
  | { status: 'skipped'; reason: 'open' | 'already_this_year' }

/**
 * Build and send the handbook to one person. `onlyIfNone` skips (no error) when one is already
 * waiting or was created this London year; without it only a waiting one stops the send, so
 * next year's copy can go after this year's was confirmed. `sentThisYear` lets a batch pass its
 * single read instead of one per person. `replaceEarlierOpen` is for the January job: a handbook
 * still waiting from an earlier year does not stop this year's (the service voids the old one
 * when the new one is created), because someone sent one with their agreement in December and
 * never confirmed it must still get the new year's copy. It only has effect with `onlyIfNone`,
 * whose year check then decides.
 */
export async function issueStaffHandbook(input: {
  employee: HandbookEmployee
  sender: HandbookSender | null
  onlyIfNone?: boolean
  sentThisYear?: ReadonlySet<string>
  replaceEarlierOpen?: boolean
  now?: Date
}): Promise<IssueHandbookOutcome> {
  const { employee } = input
  const now = input.now ?? new Date()
  const checkOpen = !(input.replaceEarlierOpen && input.onlyIfNone)
  if (checkOpen && (await hasOpenStaffHandbook(employee.employee_id))) return { status: 'skipped', reason: 'open' }
  if (input.onlyIfNone) {
    const thisYear = input.sentThisYear ?? (await employeesWithHandbookInYear(londonYearOf(now)))
    if (thisYear.has(employee.employee_id)) return { status: 'skipped', reason: 'already_this_year' }
  }

  const firstName = normalizePersonName(employee.first_name) || employee.first_name
  const lastName = normalizePersonName(employee.last_name) || employee.last_name
  const workerName = deriveFullName(firstName, lastName)
  if (!workerName.trim()) throw new Error('Add the employee\'s name to their record first.')
  const today = getTodayIsoDate()

  const html = generateStaffHandbookHTML({
    year: today.slice(0, 4),
    initials: deriveInitials(firstName, lastName),
    workerName,
    logoUrl: CONTRACT_LOGO_DATA_URI,
  })
  const parties: SigningPartyInput[] = [
    {
      role: 'worker',
      name: workerName,
      email: employee.email_address,
      employeeId: employee.employee_id,
      identityCheck: employee.date_of_birth ? 'date_of_birth' : 'none',
    },
  ]
  const prepared = await prepareSigningDocument({
    source: { html, profile: 'a4_css_page', slots: STAFF_HANDBOOK_SLOTS, hasInitials: false },
    mode: 'acknowledge',
    parties: parties.map((party) => ({ role: party.role, name: party.name })),
    sender: input.sender ? { name: input.sender.name, position: input.sender.position ?? null } : null,
  })
  const result = await createSigningRequest({
    kind: 'staff_handbook',
    subjectId: employee.employee_id,
    title: STAFF_HANDBOOK_TITLE,
    summary: `The staff handbook and privacy notice for The Anchor, edition ${STAFF_HANDBOOK_EDITION}. Please read them, then confirm you have.`,
    pdf: prepared.pdf,
    render: prepared.render,
    parties,
    createdBy: input.sender?.id ?? null,
    createdByName: input.sender?.name ?? 'The Anchor',
    createdByPosition: input.sender?.position ?? null,
    context: { issued_on: today, year: Number(today.slice(0, 4)) },
  })
  return { status: 'sent', result }
}
