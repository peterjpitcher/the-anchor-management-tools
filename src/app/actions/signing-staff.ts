'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logAuditEvent } from '@/app/actions/audit'
import { formatDateInLondon, getTodayIsoDate, isValidIsoDate } from '@/lib/dateUtils'
import { loadWorkerAgreement } from '@/lib/signing/documents/worker-agreement'
import { loadKeyholderAgreement } from '@/lib/signing/documents/keyholder-agreement-source'
import { KEYHOLDER_AGREEMENT_TITLE, KEYHOLDER_SLOTS } from '@/lib/signing/documents/keyholder-agreement'
import { findLiveKeyholderAgreement, KEYHOLDER_UNDER_18_MESSAGE } from '@/lib/signing/keyholder'
import { issueStaffHandbook } from '@/lib/signing/staff-handbook'
import { ALCOHOL_SLOTS } from '@/lib/signing/documents/alcohol-sales-authorisation'
import { findLiveAlcoholAuthorisation, loadAlcoholAuthorisation } from '@/lib/signing/alcohol-authorisation'
import { DPS_ONLY_MESSAGE, isDesignatedPremisesSupervisor } from '@/lib/signing/dps'
import { ALCOHOL_SALES_AUTHORISATION_TITLE } from '@/lib/signing/staff-handbook-wording'
import { applyWorkerAgreementSigningSlots } from '@/lib/signing/documents/worker-agreement-slots'
import { prepareSigningDocument } from '@/lib/signing/prepare'
import { POLICY_BATCH_SIZE } from '@/lib/signing/policy'
import { sendTemplateSigningRequest } from '@/lib/signing/send-template'
import {
  SigningError,
  createSigningRequest,
  type CreateSigningRequestResult,
  type PartyDelivery,
  type SigningPartyInput,
} from '@/lib/signing/service'
import { canSendSigningKind, canViewSigningKind, getSigningStaffUser, type SigningStaffUser } from '@/lib/signing/staff'
import { SINGLE_TEMPLATE_SLUGS } from '@/lib/signing/template-fields'
import { TemplateMergeError } from '@/lib/signing/template-render'
import { isRetiredTemplateSlug } from '@/lib/signing/retired'
import { getSigningTemplateBySlug } from '@/lib/signing/templates'
import { SIGNING_OPEN_STATUSES, type SigningDocumentStatus, type SigningKind } from '@/lib/signing/types'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { computeAgeAt } from '@/lib/worker-agreement'
import { displayNameWithLegal, SELECTABLE_EMPLOYEE_STATUSES } from '@/lib/employees/display-name'
import { hasLeft } from '@/lib/employees/current-staff'

/**
 * Sending staff documents for signature: the worker agreement, changes to terms, consent forms
 * and policy acknowledgements. Each ends in createSigningRequest, like every other kind.
 */

export interface SendResult {
  documentId: string
  deliveries: PartyDelivery[]
}
type ActionResult<T = undefined> = { success?: boolean; error?: string; data?: T }
/**
 * A one-off send. `mayHaveGone` comes with an error when the send stopped after its request may
 * have been created and emailed: the screen warns and does not offer to send again on the spot.
 */
export type StaffSendResult = ActionResult<SendResult> & { mayHaveGone?: boolean }

const UuidSchema = z.string().uuid()
const EmailSchema = z.string().trim().email('Enter a valid email address.').max(254)
const NameSchema = z.string().trim().min(2, 'Enter their full name.').max(120)

/**
 * The message for a failed staff signing action. SigningError and TemplateMergeError are written
 * for people. Anything else carries database, storage or provider text ("Could not read the
 * employee: <Postgres message>"), which used to reach the policies page toast and the signing
 * tab: it goes to the log and staff see the fixed sentence. The error itself is logged, so a
 * thrown TypeError keeps its stack.
 */
function failure(error: unknown, fallback = 'Something went wrong. Please try again.'): { error: string } {
  if (error instanceof SigningError) return { error: error.message }
  if (error instanceof TemplateMergeError) {
    return { error: `This document needs details that are missing: ${error.missingFields.join(', ')}.` }
  }
  console.error('Staff signing action failed:', error)
  return { error: fallback }
}

/** Created, and the link email may or may not have reached them. */
const LINK_EMAIL_MAY_HAVE_GONE =
  'Created, but we could not confirm the email went. It may have reached them, so check with them before sending again.'

/**
 * A link email that did not definitely go, in plain words. The provider's own text used to be
 * shown in the policies page toast; it goes to the log instead. Only a delivery that says the
 * provider definitely refused it (`uncertain: false`) is called not sent: anything else may have
 * gone, and telling staff it was not sent invites a second email to someone who already has one.
 */
function linkEmailProblem(delivery: PartyDelivery): string {
  if (delivery.code === 'email_suspended') {
    return 'Created, but email is switched off, so no link was emailed. They can confirm it in person.'
  }
  if (delivery.uncertain !== false) return LINK_EMAIL_MAY_HAVE_GONE
  if (delivery.code === 'recipient_suppressed') {
    // Sending again would be refused the same way, so it says what to check instead.
    return 'Created, but the email was not sent because their address has bounced before. Check the address on their record, or they can confirm it in person.'
  }
  return 'Created, but the email was not sent. Use Send Again, or they can confirm it in person.'
}

/** A one-off send that stopped once its request may have been created and emailed. */
const REQUEST_MAY_HAVE_GONE =
  'The request may have been created and the email may have gone. Check the Signing tab before sending again.'

/**
 * Whether a send that threw had already created the request, in this series for this employee.
 * The signing service emails the link and then writes more (the "sent" event to the trail, for
 * one), and the action writes the audit row after that, so some plain errors come after the email
 * went. It is read here rather than guessed from the message. The series key is the one
 * createSigningRequest files it under: the caller's seriesKey, or the kind. A failed read counts
 * as yes: staff are then told it may have gone, never that it was not sent.
 */
async function requestCreatedSince(employeeId: string, seriesKey: string, since: string): Promise<boolean> {
  try {
    const { data, error } = await createAdminClient()
      .from('signing_documents')
      .select('id')
      .eq('subject_type', 'employee')
      .eq('subject_id', employeeId)
      .eq('series_key', seriesKey)
      .in('status', [...SIGNING_OPEN_STATUSES])
      .gte('sent_at', since)
      .limit(1)
    if (error) throw error
    return (data ?? []).length > 0
  } catch (error) {
    console.error('[staff signing] Could not check whether the request was created:', error)
    return true
  }
}

/** Where a one-off send had got to, so a failure after it can be checked for a request. */
interface SendAttempt {
  employeeId: string
  seriesKey: string
  /** Every request the send creates is stamped at or after this moment. */
  startedAt: string
}

function startAttempt(employeeId: string, seriesKey: string): SendAttempt {
  return { employeeId, seriesKey, startedAt: new Date().toISOString() }
}

/**
 * The result for a one-off send that threw. A SigningError or TemplateMergeError is a refusal
 * before anything is written. Any other error, once the request was under way, may come after it
 * was created and emailed; "Please try again" would then mean a second request, which cancels the
 * link they hold, and a second email.
 */
async function sendFailure(error: unknown, attempt: SendAttempt | null): Promise<StaffSendResult> {
  const refusedBeforeCreating = error instanceof SigningError || error instanceof TemplateMergeError
  if (attempt && !refusedBeforeCreating && (await requestCreatedSince(attempt.employeeId, attempt.seriesKey, attempt.startedAt))) {
    console.error('[staff signing] Failed after the request was created; the email may have gone:', error)
    return { error: REQUEST_MAY_HAVE_GONE, mayHaveGone: true }
  }
  return failure(error)
}

interface StaffEmployee {
  employee_id: string
  first_name: string | null
  last_name: string | null
  preferred_name: string | null
  email_address: string | null
  date_of_birth: string | null
  status: string
  employment_end_date: string | null
}

const STAFF_EMPLOYEE_COLUMNS = 'employee_id, first_name, last_name, preferred_name, email_address, date_of_birth, status, employment_end_date'

/** The legal name: what the documents print and what the signer signs as. */
function employeeName(employee: Pick<StaffEmployee, 'first_name' | 'last_name'>): string {
  return [employee.first_name, employee.last_name].map((part) => part?.trim()).filter(Boolean).join(' ')
}

/**
 * The name staff see on screen: the name the team uses, with the legal name alongside where they
 * differ ("Mandy (Amanda Smith)"), as on the employee list. The policies page used to show the
 * legal name only, so people were listed under names nobody calls them.
 */
function staffScreenName(employee: Pick<StaffEmployee, 'first_name' | 'last_name' | 'preferred_name'>): string {
  return displayNameWithLegal(employee, 'Unnamed')
}

/**
 * Someone who has left cannot be sent anything new to sign: the documents govern working here,
 * and the link would go to a former employee's inbox. Someone on notice has left once their last
 * working day has passed, even before the nightly job marks them Former. The screens hide the
 * buttons for former staff; this is the server's own check, so a stale page or a crafted call
 * cannot get round it.
 */
const FORMER_EMPLOYEE_REFUSAL = 'This person has left, so documents can no longer be sent to them to sign.'

async function loadEmployee(employeeId: string): Promise<StaffEmployee | null> {
  const admin = createAdminClient()
  const { data, error } = await admin
    .from('employees')
    .select(STAFF_EMPLOYEE_COLUMNS)
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) throw new Error(`Could not read the employee: ${error.message}`)
  return (data as StaffEmployee | null) ?? null
}

/** The worker as a signer. They confirm their date of birth by link where we hold one. */
function workerParty(employee: StaffEmployee): SigningPartyInput {
  return {
    role: 'worker',
    name: employeeName(employee),
    email: employee.email_address,
    employeeId: employee.employee_id,
    identityCheck: employee.date_of_birth ? 'date_of_birth' : 'none',
  }
}

async function authorise(kind: SigningKind): Promise<{ error: string } | { user: SigningStaffUser }> {
  const user = await getSigningStaffUser()
  if (!user) return { error: 'Unauthorized' }
  if (!(await canSendSigningKind(kind, user.id))) return { error: 'Insufficient permissions' }
  return { user }
}

async function recordSend(
  user: SigningStaffUser,
  kind: SigningKind,
  employeeId: string,
  result: CreateSigningRequestResult
): Promise<SendResult> {
  await logAuditEvent({
    user_id: user.id,
    user_email: user.email ?? undefined,
    operation_type: 'send',
    resource_type: 'signing_document',
    resource_id: result.documentId,
    operation_status: 'success',
    additional_info: { kind, employee_id: employeeId, version: result.version },
  })
  revalidatePath(`/employees/${employeeId}`)
  revalidatePath('/employees/policies')
  return { documentId: result.documentId, deliveries: result.deliveries }
}

// ---------------------------------------------------------------------------
// Worker agreement
// ---------------------------------------------------------------------------

const AgreementSchema = z.object({
  employeeId: UuidSchema,
  guardianName: NameSchema.optional(),
  guardianEmail: EmailSchema.optional(),
})

/**
 * Send the zero-hours worker agreement. A worker under 18 needs a parent or guardian to sign
 * the same document. Refused while the agreement would print a blank where a detail should be.
 */
export async function sendEmploymentAgreement(input: {
  employeeId: string
  guardianName?: string
  guardianEmail?: string
}): Promise<StaffSendResult & { handbookWarning?: string }> {
  // Set as the request is sent, so a failure after that is checked for one before it is reported.
  let attempt: SendAttempt | null = null
  try {
    const parsed = AgreementSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
    const auth = await authorise('employment_agreement')
    if ('error' in auth) return auth

    const employee = await loadEmployee(parsed.data.employeeId)
    if (!employee) return { error: 'Employee not found.' }
    if (hasLeft(employee)) return { error: FORMER_EMPLOYEE_REFUSAL }

    // Whoever sends it signs for the business, so the agreement names them as issuing it.
    const built = await loadWorkerAgreement(employee.employee_id, {
      issuer: { name: auth.user.name, email: auth.user.email },
    })
    if (!built) return { error: 'Employee not found.' }
    if (built.missing.length > 0) {
      return { error: `Add these to the employee record first, so the agreement has no blanks: ${built.missing.join('; ')}.` }
    }

    const parties: SigningPartyInput[] = [workerParty(employee)]
    const under18 = built.age !== null && built.age < 18
    if (under18) {
      if (!parsed.data.guardianName || !parsed.data.guardianEmail) {
        return { error: 'This worker is under 18. Add a parent or guardian name and email so they can sign too.' }
      }
      parties.push({ role: 'guardian', name: parsed.data.guardianName, email: parsed.data.guardianEmail })
    }
    // The parent or guardian block is on Schedule 2, which the agreement includes for under 18s.
    if (under18 && !built.includesYoungWorkerSchedule) {
      return { error: 'The agreement did not include the Young Worker Schedule. Check the date of birth on the record.' }
    }

    // Signature slots go where the agreement's blank signature lines are, so the signed copy
    // shows each signature in its place.
    const slotted = applyWorkerAgreementSigningSlots(built.html, {
      includesYoungWorkerSchedule: built.includesYoungWorkerSchedule,
    })
    const prepared = await prepareSigningDocument({
      source: { html: slotted.html, profile: 'a4_css_page', slots: slotted.slots, hasInitials: true },
      mode: 'sign',
      parties: parties.map((party) => ({ role: party.role, name: party.name })),
      sender: { name: auth.user.name, position: auth.user.position },
    })

    // No series key is passed, so createSigningRequest files it under the kind.
    attempt = startAttempt(employee.employee_id, 'employment_agreement')
    const result = await createSigningRequest({
      kind: 'employment_agreement',
      subjectId: employee.employee_id,
      title: 'Zero-hours casual worker agreement',
      summary: `Your agreement with The Anchor, dated ${formatDateInLondon(built.agreementDate, { day: 'numeric', month: 'long', year: 'numeric' })}. It sets out your role, pay and the terms you work under.`,
      pdf: prepared.pdf,
      render: prepared.render,
      parties,
      createdBy: auth.user.id,
      createdByName: auth.user.name,
      createdByPosition: auth.user.position,
      context: { agreement_date: built.agreementDate, under_18: under18 },
    })

    // The checklist's "agreement drafted" tick follows the send; "accepted" follows the signature.
    const admin = createAdminClient()
    const { error: checklistError } = await admin.from('employee_onboarding_checklist').upsert(
      {
        employee_id: employee.employee_id,
        employment_agreement_drafted: true,
        employment_agreement_date: getTodayIsoDate(),
      },
      { onConflict: 'employee_id' }
    )
    if (checklistError) console.error('Could not tick the onboarding checklist after sending the agreement:', checklistError)

    const sent = await recordSend(auth.user, 'employment_agreement', employee.employee_id, result)
    // A new starter gets the staff handbook with their agreement. It is a separate send: a
    // failure here never undoes the agreement that has just gone, it comes back as a warning.
    const handbookWarning = await sendHandbookAlongsideAgreement(auth.user, employee)
    return { success: true, data: sent, ...(handbookWarning ? { handbookWarning } : {}) }
  } catch (error) {
    return sendFailure(error, attempt)
  }
}

/**
 * Issue the staff handbook after the staff agreement went. Skipped (no warning) when one is
 * already waiting or was sent this year. Returns the warning to show, or null.
 */
async function sendHandbookAlongsideAgreement(user: SigningStaffUser, employee: StaffEmployee): Promise<string | null> {
  try {
    if (!(await canSendSigningKind('staff_handbook', user.id))) {
      return 'The agreement was sent, but you cannot send the staff handbook. Ask someone who can to send it from the Signing tab.'
    }
    const outcome = await issueStaffHandbook({
      employee,
      sender: { id: user.id, name: user.name, position: user.position },
      onlyIfNone: true,
    })
    if (outcome.status === 'skipped') return null
    await recordSend(user, 'staff_handbook', employee.employee_id, outcome.result)
    return handbookDeliveryWarning(outcome.result.deliveries)
  } catch (error) {
    console.error('Could not send the staff handbook after the agreement:', error)
    return 'The agreement was sent, but the staff handbook could not be sent. Send it from the Signing tab.'
  }
}

/** A handbook delivery that did not definitely go, for the warning that follows the agreement. */
function handbookDeliveryWarning(deliveries: PartyDelivery[]): string | null {
  const problem = keyholderDeliveryWarning(deliveries)
  return problem ? `Staff handbook: ${problem}` : null
}

// ---------------------------------------------------------------------------
// Keyholder agreement
// ---------------------------------------------------------------------------

const KeyholderSchema = z.object({
  employeeId: UuidSchema,
  /**
   * Set by the employee save when a manager ticks keyholder: an agreement already out or signed
   * is then not an error, there is simply nothing to send.
   */
  onlyIfNone: z.boolean().optional(),
})

/** What a delivery that did not definitely go means for staff, for the save's warning. */
function keyholderDeliveryWarning(deliveries: PartyDelivery[]): string | null {
  for (const delivery of deliveries) {
    if (delivery.email_status === 'none') {
      return 'There is no email address on their record, so use "Sign in Person" on the Signing tab.'
    }
    if (delivery.email_status === 'failed') return linkEmailProblem(delivery)
  }
  return null
}

/**
 * Send the keyholder agreement: the same checks and the same signer as the worker agreement
 * (the person sending signs for the business, the keyholder confirms their date of birth), and
 * refused for a leaver, for anyone under 18, while it would print a blank, and while one is
 * already out or signed. `skipped` comes back, with no error, when `onlyIfNone` is set and one
 * is already live.
 */
export async function sendKeyholderAgreement(input: {
  employeeId: string
  onlyIfNone?: boolean
}): Promise<StaffSendResult & { skipped?: boolean; deliveryWarning?: string }> {
  let attempt: SendAttempt | null = null
  try {
    const parsed = KeyholderSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
    const auth = await authorise('keyholder_agreement')
    if ('error' in auth) return auth

    const employee = await loadEmployee(parsed.data.employeeId)
    if (!employee) return { error: 'Employee not found.' }
    if (hasLeft(employee)) return { error: FORMER_EMPLOYEE_REFUSAL }

    // Checked here, not only in the Signing tab: MCP, a stale tab or a direct call must never send
    // a "you become a keyholder" agreement to someone the record says is not one.
    const { data: keyholderRow, error: keyholderError } = await createAdminClient()
      .from('employees')
      .select('keyholder_status')
      .eq('employee_id', employee.employee_id)
      .maybeSingle()
    if (keyholderError) throw new Error(`Could not read the keyholder status: ${keyholderError.message}`)
    if ((keyholderRow as { keyholder_status: boolean | null } | null)?.keyholder_status !== true) {
      return { error: 'This person is not marked as a keyholder. Tick "Employee is a keyholder" on their record first.' }
    }

    const live = await findLiveKeyholderAgreement(employee.employee_id)
    if (live) {
      if (parsed.data.onlyIfNone) return { success: true, skipped: true }
      return {
        error:
          live === 'signed'
            ? 'A keyholder agreement has already been signed for this person.'
            : 'A keyholder agreement has already been sent and is waiting to be signed.',
      }
    }

    const built = await loadKeyholderAgreement(employee.employee_id, { issuer: { name: auth.user.name } })
    if (!built) return { error: 'Employee not found.' }
    if (built.missing.length > 0) {
      return { error: `Add these to the employee record first, so the agreement has no blanks: ${built.missing.join('; ')}.` }
    }
    if (built.age !== null && built.age < 18) return { error: KEYHOLDER_UNDER_18_MESSAGE }

    const parties: SigningPartyInput[] = [workerParty(employee)]
    const prepared = await prepareSigningDocument({
      source: { html: built.html, profile: 'a4_css_page', slots: KEYHOLDER_SLOTS, hasInitials: false },
      mode: 'sign',
      parties: parties.map((party) => ({ role: party.role, name: party.name })),
      sender: { name: auth.user.name, position: auth.user.position },
    })

    attempt = startAttempt(employee.employee_id, 'keyholder_agreement')
    const result = await createSigningRequest({
      kind: 'keyholder_agreement',
      subjectId: employee.employee_id,
      title: KEYHOLDER_AGREEMENT_TITLE,
      summary: `Your keyholder agreement with The Anchor, dated ${formatDateInLondon(built.agreementDate, { day: 'numeric', month: 'long', year: 'numeric' })}. It sets out how you look after the keys and access items you are given.`,
      pdf: prepared.pdf,
      render: prepared.render,
      parties,
      createdBy: auth.user.id,
      createdByName: auth.user.name,
      createdByPosition: auth.user.position,
      context: { agreement_date: built.agreementDate },
    })

    const sent = await recordSend(auth.user, 'keyholder_agreement', employee.employee_id, result)
    const deliveryWarning = keyholderDeliveryWarning(sent.deliveries)
    return { success: true, data: sent, ...(deliveryWarning ? { deliveryWarning } : {}) }
  } catch (error) {
    return sendFailure(error, attempt)
  }
}

// ---------------------------------------------------------------------------
// Staff handbook and privacy notice
// ---------------------------------------------------------------------------

const HandbookSchema = z.object({ employeeId: UuidSchema })

/**
 * Send the staff handbook and privacy notice to confirm. Refused for a leaver and while one is
 * already waiting to be confirmed; one confirmed in an earlier year does not stop a new one.
 * With no email on the record it is still created, and the warning says to use "Sign in Person".
 */
export async function sendStaffHandbook(input: {
  employeeId: string
}): Promise<StaffSendResult & { deliveryWarning?: string }> {
  let attempt: SendAttempt | null = null
  try {
    const parsed = HandbookSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
    const auth = await authorise('staff_handbook')
    if ('error' in auth) return auth

    const employee = await loadEmployee(parsed.data.employeeId)
    if (!employee) return { error: 'Employee not found.' }
    if (hasLeft(employee)) return { error: FORMER_EMPLOYEE_REFUSAL }

    attempt = startAttempt(employee.employee_id, 'staff_handbook')
    const outcome = await issueStaffHandbook({
      employee,
      sender: { id: auth.user.id, name: auth.user.name, position: auth.user.position },
    })
    if (outcome.status === 'skipped') {
      return { error: 'A staff handbook has already been sent and is waiting to be confirmed.' }
    }
    const sent = await recordSend(auth.user, 'staff_handbook', employee.employee_id, outcome.result)
    const deliveryWarning = keyholderDeliveryWarning(sent.deliveries)
    return { success: true, data: sent, ...(deliveryWarning ? { deliveryWarning } : {}) }
  } catch (error) {
    return sendFailure(error, attempt)
  }
}

// ---------------------------------------------------------------------------
// Alcohol sales authorisation
// ---------------------------------------------------------------------------

/**
 * Send the alcohol sales authorisation. Only the Designated Premises Supervisor's own login may
 * send it, because the sender signs for the business: Peter's login and the MCP server are
 * refused. Also refused for a leaver, with no email on the record, and while one is already out
 * or signed (one per worker). Workers under 18 are allowed: the text has a section for them.
 */
export async function sendAlcoholSalesAuthorisation(input: {
  employeeId: string
}): Promise<StaffSendResult> {
  let attempt: SendAttempt | null = null
  try {
    const parsed = HandbookSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
    const auth = await authorise('alcohol_sales_authorisation')
    if ('error' in auth) return auth
    if (!isDesignatedPremisesSupervisor(auth.user.email)) return { error: DPS_ONLY_MESSAGE }

    const employee = await loadEmployee(parsed.data.employeeId)
    if (!employee) return { error: 'Employee not found.' }
    if (hasLeft(employee)) return { error: FORMER_EMPLOYEE_REFUSAL }
    if (!employee.email_address?.trim()) {
      return { error: 'There is no email address on their record. Add one first, so they can sign it.' }
    }

    const live = await findLiveAlcoholAuthorisation(employee.employee_id)
    if (live) {
      return {
        error:
          live === 'signed'
            ? 'An alcohol sales authorisation has already been signed for this person.'
            : 'An alcohol sales authorisation has already been sent and is waiting to be signed.',
      }
    }

    const built = await loadAlcoholAuthorisation(employee.employee_id)
    if (!built) return { error: 'Employee not found.' }
    if (built.missing.length > 0) {
      return { error: `Add these to the employee record first, so the authorisation has no blanks: ${built.missing.join('; ')}.` }
    }

    const parties: SigningPartyInput[] = [workerParty(employee)]
    const prepared = await prepareSigningDocument({
      source: { html: built.html, profile: 'a4_css_page', slots: ALCOHOL_SLOTS, hasInitials: false },
      mode: 'sign',
      parties: parties.map((party) => ({ role: party.role, name: party.name })),
      sender: { name: auth.user.name, position: auth.user.position },
    })

    attempt = startAttempt(employee.employee_id, 'alcohol_sales_authorisation')
    const result = await createSigningRequest({
      kind: 'alcohol_sales_authorisation',
      subjectId: employee.employee_id,
      title: ALCOHOL_SALES_AUTHORISATION_TITLE,
      summary: `Your authorisation to sell and supply alcohol at The Anchor, dated ${formatDateInLondon(built.agreementDate, { day: 'numeric', month: 'long', year: 'numeric' })}. It sets out the conditions you must follow.`,
      pdf: prepared.pdf,
      render: prepared.render,
      parties,
      createdBy: auth.user.id,
      createdByName: auth.user.name,
      createdByPosition: auth.user.position,
      context: { authorisation_date: built.agreementDate },
    })
    return { success: true, data: await recordSend(auth.user, 'alcohol_sales_authorisation', employee.employee_id, result) }
  } catch (error) {
    return sendFailure(error, attempt)
  }
}

// ---------------------------------------------------------------------------
// Template documents for one employee
// ---------------------------------------------------------------------------

const StaffTemplateSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('terms_variation'),
    employeeId: UuidSchema,
    changeSummary: z.string().trim().min(10, 'Describe what is changing.').max(4000),
    effectiveDate: z.string().refine(isValidIsoDate, 'Choose the date the change starts.'),
  }),
  z.object({
    kind: z.literal('deduction_consent'),
    employeeId: UuidSchema,
    deductionDetails: z.string().trim().min(10, 'Describe what may be deducted, and when.').max(4000),
  }),
  z.object({
    kind: z.literal('working_time_opt_out'),
    employeeId: UuidSchema,
  }),
  z.object({
    kind: z.literal('guardian_consent'),
    employeeId: UuidSchema,
    guardianName: NameSchema,
    guardianEmail: EmailSchema,
  }),
])
export type StaffTemplateInput = z.input<typeof StaffTemplateSchema>

export async function sendStaffTemplateDocument(input: StaffTemplateInput): Promise<StaffSendResult> {
  // Set as the request is sent, so a failure after that is checked for one before it is reported.
  let attempt: SendAttempt | null = null
  try {
    const parsed = StaffTemplateSchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
    const data = parsed.data
    const auth = await authorise(data.kind)
    if ('error' in auth) return auth

    const employee = await loadEmployee(data.employeeId)
    if (!employee) return { error: 'Employee not found.' }
    if (hasLeft(employee)) return { error: FORMER_EMPLOYEE_REFUSAL }
    const name = employeeName(employee)
    if (!name) return { error: 'Add the employee\'s name to their record first.' }
    const age = computeAgeAt(employee.date_of_birth, getTodayIsoDate())

    let mergeValues: Record<string, string>
    let parties: SigningPartyInput[]
    let summary: string

    switch (data.kind) {
      case 'terms_variation':
        mergeValues = {
          worker_name: name,
          change_summary: data.changeSummary,
          effective_date: formatDateInLondon(data.effectiveDate, { day: 'numeric', month: 'long', year: 'numeric' }),
        }
        parties = [workerParty(employee)]
        summary = 'A change to the terms you work under. Please read what is changing and when it starts.'
        break
      case 'deduction_consent':
        mergeValues = { worker_name: name, deduction_details: data.deductionDetails }
        parties = [workerParty(employee)]
        summary = 'This asks for your agreement to specific deductions from your wages. Read exactly what it covers before you agree.'
        break
      case 'working_time_opt_out':
        // The law does not let a worker under 18 opt out, so we do not ask.
        if (age === null) return { error: 'Add the employee\'s date of birth first. A worker under 18 cannot opt out.' }
        if (age < 18) return { error: 'A worker under 18 cannot opt out of the working time limits.' }
        mergeValues = { worker_name: name }
        parties = [workerParty(employee)]
        summary = 'This is your choice. It asks whether you agree to give up the 48-hour average weekly limit. You can say no.'
        break
      case 'guardian_consent':
        if (age !== null && age >= 18) return { error: 'This worker is 18 or over, so no parent or guardian consent is needed.' }
        mergeValues = { worker_name: name, guardian_name: data.guardianName }
        parties = [{ role: 'guardian', name: data.guardianName, email: data.guardianEmail }]
        summary = `We are asking for your consent for ${name} to work with us.`
        break
    }

    // No series key is passed, so createSigningRequest files it under the kind.
    attempt = startAttempt(employee.employee_id, data.kind)
    const result = await sendTemplateSigningRequest({
      kind: data.kind,
      slug: SINGLE_TEMPLATE_SLUGS[data.kind],
      subjectId: employee.employee_id,
      mergeValues,
      parties,
      user: auth.user,
      summary,
      subtitle: `Prepared for ${name}`,
    })
    return { success: true, data: await recordSend(auth.user, data.kind, employee.employee_id, result) }
  } catch (error) {
    return sendFailure(error, attempt)
  }
}

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

export interface PolicyStaffRow {
  employeeId: string
  name: string
  email: string | null
  /** Where this person is with the current version of the policy. */
  state: 'confirmed' | 'waiting' | 'declined' | 'outdated' | 'not_sent'
  documentId: string | null
  /** When they confirmed, or when it was last sent. */
  at: string | null
  confirmedVersion: number | null
}

export interface PolicyOverview {
  slug: string
  title: string
  version: number
  isActive: boolean
  staff: PolicyStaffRow[]
}

const SlugSchema = z.string().regex(/^[a-z0-9-]{3,80}$/)

function policySeriesKey(slug: string): string {
  return `policy:${slug}`
}

/**
 * Everyone still working here. Staff working their notice are included: they work shifts until
 * they leave. Once their last working day has passed they have left, so they drop off the list.
 */
async function loadCurrentStaff(): Promise<StaffEmployee[]> {
  const admin = createAdminClient()
  const staff = await fetchAllRows<StaffEmployee>(
    (from, to) =>
      admin
        .from('employees')
        .select(STAFF_EMPLOYEE_COLUMNS)
        .in('status', [...SELECTABLE_EMPLOYEE_STATUSES])
        .order('employee_id', { ascending: true })
        .range(from, to),
    { label: 'current staff for policies' }
  )
  // In the order of the names on screen.
  return staff
    .filter((employee) => !hasLeft(employee))
    .sort((left, right) => staffScreenName(left).localeCompare(staffScreenName(right)))
}

export interface PolicyTemplateSummary {
  slug: string
  title: string
  version: number
  isActive: boolean
}

/** The policies there are, for the policies page to choose between. */
export async function getPolicyTemplates(): Promise<ActionResult<PolicyTemplateSummary[]>> {
  try {
    const user = await getSigningStaffUser()
    if (!user) return { error: 'Unauthorized' }
    if (!(await canViewSigningKind('policy_acknowledgement', user.id))) return { error: 'Insufficient permissions' }
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('signing_templates')
      .select('slug, title, version, is_active')
      .eq('kind', 'policy_acknowledgement')
      .order('title', { ascending: true })
    if (error) throw new Error(`Could not read the policies: ${error.message}`)
    return {
      success: true,
      // The policies staff training replaced can never be sent again, so they are not listed.
      data: ((data ?? []) as Array<{ slug: string; title: string; version: number; is_active: boolean }>)
        .filter((row) => !isRetiredTemplateSlug(row.slug))
        .map((row) => ({
          slug: row.slug,
          title: row.title,
          version: row.version,
          isActive: row.is_active,
        })),
    }
  } catch (error) {
    return failure(error, 'Refresh the page to try again.')
  }
}

/** Who has confirmed the current version of a policy, and who has not. */
export async function getPolicyOverview(slug: string): Promise<ActionResult<PolicyOverview>> {
  try {
    if (!SlugSchema.safeParse(slug).success) return { error: 'Unknown policy.' }
    const user = await getSigningStaffUser()
    if (!user) return { error: 'Unauthorized' }
    if (!(await canViewSigningKind('policy_acknowledgement', user.id))) return { error: 'Insufficient permissions' }

    const template = await getSigningTemplateBySlug(slug)
    if (!template || template.kind !== 'policy_acknowledgement') return { error: 'Policy not found.' }

    const staff = await loadCurrentStaff()
    const admin = createAdminClient()
    type PolicyDocument = {
      id: string
      subject_id: string
      status: SigningDocumentStatus
      version: number
      template_version: number | null
      sent_at: string
      completed_at: string | null
    }
    // Every send to every person, over the life of the policy, so it is read in pages.
    const documents = await fetchAllRows<PolicyDocument>(
      (from, to) =>
        admin
          .from('signing_documents')
          .select('id, subject_id, status, version, template_version, sent_at, completed_at')
          .eq('subject_type', 'employee')
          .eq('series_key', policySeriesKey(slug))
          .order('id', { ascending: true })
          .range(from, to),
      { label: 'policy records' }
    )
    // Newest first, so the first document seen for a person is their latest.
    documents.sort((left, right) => right.version - left.version)
    const latest = new Map<string, PolicyDocument>()
    const latestConfirmed = new Map<string, PolicyDocument>()
    for (const document of documents) {
      if (!latest.has(document.subject_id)) latest.set(document.subject_id, document)
      if (document.status === 'completed' && !latestConfirmed.has(document.subject_id)) {
        latestConfirmed.set(document.subject_id, document)
      }
    }

    const rows: PolicyStaffRow[] = staff.map((employee) => {
      const last = latest.get(employee.employee_id) ?? null
      const confirmed = latestConfirmed.get(employee.employee_id) ?? null
      let state: PolicyStaffRow['state'] = 'not_sent'
      if (confirmed && confirmed.template_version === template.version) state = 'confirmed'
      else if (last && (last.status === 'sent' || last.status === 'part_signed')) state = 'waiting'
      else if (last && last.status === 'declined') state = 'declined'
      else if (confirmed) state = 'outdated'
      return {
        employeeId: employee.employee_id,
        name: staffScreenName(employee),
        email: employee.email_address,
        state,
        documentId: (state === 'confirmed' ? confirmed?.id : last?.id) ?? null,
        at: state === 'confirmed' ? confirmed?.completed_at ?? null : last?.sent_at ?? null,
        confirmedVersion: confirmed?.template_version ?? null,
      }
    })

    return {
      success: true,
      data: { slug, title: template.title, version: template.version, isActive: template.is_active, staff: rows },
    }
  } catch (error) {
    return failure(error, 'Refresh the page to try again.')
  }
}

const SendPolicySchema = z.object({
  slug: SlugSchema,
  employeeIds: z.array(UuidSchema).min(1, 'Choose at least one person.').max(POLICY_BATCH_SIZE),
})

export interface PolicySendOutcome {
  /** Emailed a link. */
  sent: number
  /**
   * Created, but with no email address on their record nothing was emailed: they read and
   * confirm it in person, on a venue device or in the staff portal. These used to be counted as
   * sent, so the page said a link had been emailed to people who got nothing.
   */
  signInPerson: Array<{ name: string }>
  /**
   * Created, but the link email did not definitely go: email is switched off, the provider
   * refused it, it may have gone and we did not hear back, or the send stopped part way after
   * the request was created. The reason says which. These used to be listed as "not sent",
   * which is wrong when the email may have reached them.
   */
  emailNotConfirmed: Array<{ name: string; reason: string }>
  /**
   * Refused before any request existed for them, so nothing was emailed: not found, has left,
   * details missing, or a failure before the request was written. A send that failed once the
   * request existed is under emailNotConfirmed instead.
   */
  failed: Array<{ name: string; reason: string }>
}

/**
 * Send a policy to a batch of staff to read and confirm. The page calls this repeatedly for a
 * long list. One person failing does not stop the rest; the result names who did not get it.
 */
export async function sendPolicyAcknowledgements(input: { slug: string; employeeIds: string[] }): Promise<ActionResult<PolicySendOutcome>> {
  try {
    const parsed = SendPolicySchema.safeParse(input)
    if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'Check the details and try again.' }
    const auth = await authorise('policy_acknowledgement')
    if ('error' in auth) return auth

    const outcome: PolicySendOutcome = { sent: 0, signInPerson: [], emailNotConfirmed: [], failed: [] }
    for (const employeeId of parsed.data.employeeIds) {
      const employee = await loadEmployee(employeeId)
      const name = employee ? staffScreenName(employee) : 'Unknown'
      if (!employee) {
        outcome.failed.push({ name, reason: 'Employee not found.' })
        continue
      }
      if (hasLeft(employee)) {
        outcome.failed.push({ name, reason: FORMER_EMPLOYEE_REFUSAL })
        continue
      }
      const attempt = startAttempt(employee.employee_id, policySeriesKey(parsed.data.slug))
      let result: CreateSigningRequestResult
      try {
        result = await sendTemplateSigningRequest({
          kind: 'policy_acknowledgement',
          slug: parsed.data.slug,
          subjectId: employee.employee_id,
          // The document carries the legal name, as every official record does.
          mergeValues: { worker_name: employeeName(employee) || 'Unnamed' },
          parties: [workerParty(employee)],
          user: auth.user,
          summary: 'Please read this policy and confirm you have understood it. Ask your manager about anything that is unclear.',
          seriesKey: policySeriesKey(parsed.data.slug),
        })
      } catch (error) {
        // A template that is off or unfinished stops everyone, so say so once and stop.
        if (error instanceof SigningError && error.code.startsWith('template_')) return { error: error.message }
        // A SigningError or TemplateMergeError is a refusal before anything is written. Any other
        // error may come after the request was created and its email went, which is never "not sent".
        const refusedBeforeCreating = error instanceof SigningError || error instanceof TemplateMergeError
        if (!refusedBeforeCreating && (await requestCreatedSince(attempt.employeeId, attempt.seriesKey, attempt.startedAt))) {
          console.error('[policy send] Failed after the request was created; the email may have gone:', error)
          outcome.emailNotConfirmed.push({ name, reason: LINK_EMAIL_MAY_HAVE_GONE })
        } else {
          outcome.failed.push({ name, reason: failure(error).error })
        }
        continue
      }

      const delivery: PartyDelivery | undefined = result.deliveries[0]
      if (delivery?.email_status === 'failed') {
        console.error('[policy send] Link email did not go:', {
          documentId: result.documentId,
          partyId: delivery.partyId,
          code: delivery.code ?? null,
          uncertain: delivery.uncertain ?? null,
          message: delivery.error ?? null,
        })
        outcome.emailNotConfirmed.push({ name, reason: linkEmailProblem(delivery) })
      } else if (delivery?.email_status === 'none') {
        outcome.signInPerson.push({ name })
      } else {
        outcome.sent += 1
      }
      try {
        await recordSend(auth.user, 'policy_acknowledgement', employee.employee_id, result)
      } catch (error) {
        // It was created and counted above. A failed audit row or page refresh must not move
        // them into "not sent".
        console.error('[policy send] Created, but the send could not be recorded:', error)
      }
    }
    return { success: true, data: outcome }
  } catch (error) {
    return failure(error, 'The policy could not be sent. Refresh the page to see who has it, then try again.')
  }
}
