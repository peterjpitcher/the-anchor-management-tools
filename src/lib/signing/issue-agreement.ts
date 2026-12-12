import type { SupabaseClient } from '@supabase/supabase-js'
import { formatDateInLondon, getTodayIsoDate } from '@/lib/dateUtils'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadWorkerAgreement } from './documents/worker-agreement'
import { applyWorkerAgreementSigningSlots } from './documents/worker-agreement-slots'
import { prepareSigningDocument } from './prepare'
import { createSigningRequest, type CreateSigningRequestResult, type SigningPartyInput } from './service'
import type { SigningStaffUser } from './staff'
import { workerParty, type StaffEmployee } from './staff-employee'

/**
 * Build and send the zero-hours worker agreement: the one core used by the Signing tab button
 * (sendEmploymentAgreement in src/app/actions/signing-staff.ts) and by the automatic new starter
 * send. Not a server action (no 'use server'): the permission check lives in the action, and the
 * automatic caller is the onboarding completion and the daily job.
 *
 * `sender` signs for the business. Refused, with the reason in words for a person, while the
 * agreement would print a blank, or for a worker under 18 with no parent or guardian given.
 */

export type IssueAgreementOutcome =
  | {
      status: 'refused'
      error: string
      /** The record fields the agreement is missing, when that is why. */
      missing: string[]
      /** True when the worker is under 18 and no parent or guardian was given. */
      needsGuardian: boolean
    }
  | { status: 'sent'; result: CreateSigningRequestResult }

export async function issueEmploymentAgreement(input: {
  employee: StaffEmployee
  sender: SigningStaffUser
  guardian?: { name?: string | null; email?: string | null }
  /** Read the hourly rate with this client (the service role, for system callers). */
  rateClient?: SupabaseClient
  /** Called just before the request is created, so a caller can tell a failure after it from one before. */
  onRequestStarting?: () => void
}): Promise<IssueAgreementOutcome> {
  const { employee, sender } = input

  // Whoever sends it signs for the business, so the agreement names them as issuing it.
  const built = await loadWorkerAgreement(employee.employee_id, {
    issuer: { name: sender.name, email: sender.email },
    rateClient: input.rateClient,
  })
  if (!built) return { status: 'refused', error: 'Employee not found.', missing: [], needsGuardian: false }
  if (built.missing.length > 0) {
    return {
      status: 'refused',
      error: `Add these to the employee record first, so the agreement has no blanks: ${built.missing.join('; ')}.`,
      missing: built.missing,
      needsGuardian: false,
    }
  }

  const parties: SigningPartyInput[] = [workerParty(employee)]
  const under18 = built.age !== null && built.age < 18
  if (under18) {
    // What the sender typed wins; otherwise the parent or guardian on the employee record
    // (collected at onboarding, editable on the employee page).
    const guardianName = input.guardian?.name?.trim() || employee.guardian_name?.trim() || null
    const guardianEmail = input.guardian?.email?.trim() || employee.guardian_email?.trim() || null
    if (!guardianName || !guardianEmail) {
      return {
        status: 'refused',
        error: 'This worker is under 18. Add a parent or guardian name and email (on their employee record or here) so they can sign too.',
        missing: [],
        needsGuardian: true,
      }
    }
    parties.push({ role: 'guardian', name: guardianName, email: guardianEmail })
  }
  // The parent or guardian block is on Schedule 2, which the agreement includes for under 18s.
  if (under18 && !built.includesYoungWorkerSchedule) {
    return {
      status: 'refused',
      error: 'The agreement did not include the Young Worker Schedule. Check the date of birth on the record.',
      missing: [],
      needsGuardian: false,
    }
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
    sender: { name: sender.name, position: sender.position },
  })

  input.onRequestStarting?.()
  // No series key is passed, so createSigningRequest files it under the kind.
  const result = await createSigningRequest({
    kind: 'employment_agreement',
    subjectId: employee.employee_id,
    title: 'Zero-hours casual worker agreement',
    summary: `Your agreement with The Anchor, dated ${formatDateInLondon(built.agreementDate, { day: 'numeric', month: 'long', year: 'numeric' })}. It sets out your role, pay and the terms you work under.`,
    pdf: prepared.pdf,
    render: prepared.render,
    parties,
    createdBy: sender.id,
    createdByName: sender.name,
    createdByPosition: sender.position,
    context: { agreement_date: built.agreementDate, under_18: under18 },
  })

  // The checklist's "agreement drafted" tick follows the send; "accepted" follows the signature.
  const { error: checklistError } = await createAdminClient().from('employee_onboarding_checklist').upsert(
    {
      employee_id: employee.employee_id,
      employment_agreement_drafted: true,
      employment_agreement_date: getTodayIsoDate(),
    },
    { onConflict: 'employee_id' }
  )
  if (checklistError) console.error('Could not tick the onboarding checklist after sending the agreement:', checklistError)

  return { status: 'sent', result }
}
