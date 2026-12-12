import { toLocalIsoDate } from '@/lib/dateUtils'
import { getAppUrl } from '@/lib/env'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { signingKindOptions } from './kinds'
import { staffScreenName } from './staff-employee'
import { buildOptOutTemplateOffEmail, buildOutstandingStaffDocumentsEmail, buildStaffDocumentExpiredEmail, type OutstandingStaffDocument } from './staff-notice-emails'
import { noticeFailure, sendManagerNotice } from './staff-notices'
import { SIGNING_OPEN_STATUSES, type SigningDocumentRow } from './types'

/**
 * Keeping the manager mailbox told about unsigned staff documents (owner decision 7,
 * 12 December 2026), so nothing staff must sign depends on someone remembering:
 *
 *  - when a staff document expires unsigned, the manager mailbox is emailed as well as whoever
 *    sent it (`notifyManagerOfStaffExpiry`, called by the daily signing job);
 *  - every morning, one email lists every staff document still waiting, with the person, the
 *    document, when it was sent and when they were last reminded. It is sent only when there is at
 *    least one (`runOutstandingStaffDocuments`).
 *
 * The expiry notice covers every document tied to an employee (decision 7: "any staff document").
 * The daily list leaves out staff training (`signingReminders: false`), which chases its own items
 * through the training feature: that was a choice, reported to the owner. Not a server action.
 */

/** A kind that belongs on these emails: tied to an employee and chased by the signing job. */
export function isStaffDocumentKind(kind: string): boolean {
  return signingKindOptions(kind).signingReminders
}

/** For the daily list: tied to an employee and chased by the signing job (not training). */
export function isStaffDocument(document: Pick<SigningDocumentRow, 'subject_type' | 'kind'>): boolean {
  return document.subject_type === 'employee' && isStaffDocumentKind(document.kind)
}

/**
 * A staff document expired unsigned: tell the manager mailbox. Returns false when it was not sent
 * (the caller records that, so the daily alert sees it); true when sent or not a staff document.
 */
export async function notifyManagerOfStaffExpiry(document: SigningDocumentRow): Promise<boolean> {
  if (document.subject_type !== 'employee') return true
  const { data } = await createAdminClient()
    .from('employees')
    .select('first_name, last_name, preferred_name')
    .eq('employee_id', document.subject_id)
    .maybeSingle()
  const person = data ? staffScreenName(data as { first_name: string | null; last_name: string | null; preferred_name: string | null }) : 'A member of staff'
  const outcome = await sendManagerNotice({
    email: buildStaffDocumentExpiredEmail({
      person,
      document: document.title,
      sentAt: document.sent_at,
      employeeUrl: `${getAppUrl()}/employees/${document.subject_id}`,
    }),
    onceKey: `staff-doc-expired:${document.id}`,
    ttlHours: 24 * 30,
    metadata: { signing_document_id: document.id },
  })
  return outcome.sent || outcome.duplicate || outcome.suspended === true
}

export interface OptOutTemplateReminderRun {
  pending: number
  sent: boolean
}

/**
 * The once-a-day email while the 48-hour opt-out template is switched off or unfinished, naming
 * everyone who has not been offered it. Sent only when someone is waiting. A failed send that is
 * not a kill switch or a repeat fails the step, so the cron alerts.
 */
export async function runOptOutTemplateReminder(options: { now?: Date; people: Array<{ employeeId: string; name: string }> }): Promise<OptOutTemplateReminderRun> {
  const today = toLocalIsoDate(options.now ?? new Date())
  const unique = new Map<string, { employeeId: string; name: string }>()
  for (const person of options.people) unique.set(person.employeeId, person)
  const people = [...unique.values()].sort((x, y) => x.name.localeCompare(y.name))
  if (people.length === 0) return { pending: 0, sent: false }
  const base = getAppUrl()
  const outcome = await sendManagerNotice({
    email: buildOptOutTemplateOffEmail({
      people: people.map((person) => ({ name: person.name, url: `${base}/employees/${person.employeeId}` })),
      templatesUrl: `${base}/settings/signing-templates`,
    }),
    onceKey: `optout-template-off:${today}`,
    ttlHours: 20,
    metadata: { pending: people.length },
  })
  const failure = noticeFailure(outcome)
  if (failure) throw new Error(`The opt-out template email was not sent: ${failure}`)
  return { pending: people.length, sent: outcome.sent }
}

export interface OutstandingStaffDocumentsRun {
  londonDate: string
  outstanding: number
  sent: boolean
}

export async function runOutstandingStaffDocuments(options: { now?: Date } = {}): Promise<OutstandingStaffDocumentsRun> {
  const now = options.now ?? new Date()
  const today = toLocalIsoDate(now)
  const run: OutstandingStaffDocumentsRun = { londonDate: today, outstanding: 0, sent: false }
  const admin = createAdminClient()

  const open = (
    await fetchAllRows<Pick<SigningDocumentRow, 'id' | 'subject_type' | 'subject_id' | 'kind' | 'title' | 'sent_at' | 'expires_at'>>(
      (from, to) =>
        admin
          .from('signing_documents')
          .select('id, subject_type, subject_id, kind, title, sent_at, expires_at')
          .eq('subject_type', 'employee')
          .in('status', [...SIGNING_OPEN_STATUSES])
          .order('id', { ascending: true })
          .range(from, to),
      { label: 'open staff documents' }
    )
  ).filter(isStaffDocument)
  run.outstanding = open.length
  if (open.length === 0) return run

  const employeeIds = Array.from(new Set(open.map((document) => document.subject_id)))
  const names = new Map<string, string>()
  const lastReminder = new Map<string, string>()
  for (let index = 0; index < employeeIds.length; index += 100) {
    const { data, error } = await admin
      .from('employees')
      .select('employee_id, first_name, last_name, preferred_name')
      .in('employee_id', employeeIds.slice(index, index + 100))
    if (error) throw new Error(`Could not read the names for the outstanding documents: ${error.message}`)
    for (const row of (data ?? []) as Array<{ employee_id: string; first_name: string | null; last_name: string | null; preferred_name: string | null }>) {
      names.set(row.employee_id, staffScreenName(row))
    }
  }
  const documentIds = open.map((document) => document.id)
  for (let index = 0; index < documentIds.length; index += 100) {
    const { data, error } = await admin
      .from('signing_parties')
      .select('document_id, last_reminded_at')
      .in('document_id', documentIds.slice(index, index + 100))
      .not('last_reminded_at', 'is', null)
    if (error) throw new Error(`Could not read the reminders for the outstanding documents: ${error.message}`)
    for (const row of (data ?? []) as Array<{ document_id: string; last_reminded_at: string }>) {
      const earlier = lastReminder.get(row.document_id)
      if (!earlier || row.last_reminded_at > earlier) lastReminder.set(row.document_id, row.last_reminded_at)
    }
  }

  const items: OutstandingStaffDocument[] = open
    .map((document) => ({
      person: names.get(document.subject_id) ?? 'A member of staff',
      document: document.title,
      sentAt: document.sent_at,
      lastReminderAt: lastReminder.get(document.id) ?? null,
      url: `${getAppUrl()}/employees/${document.subject_id}`,
    }))
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.person.localeCompare(b.person))

  const outcome = await sendManagerNotice({
    email: buildOutstandingStaffDocumentsEmail({ documents: items, today }),
    onceKey: `staff-docs-outstanding:${today}`,
    ttlHours: 20,
    metadata: { outstanding: items.length },
  })
  run.sent = outcome.sent
  const failure = noticeFailure(outcome)
  if (failure) throw new Error(`The outstanding staff documents email was not sent: ${failure}`)
  return run
}
