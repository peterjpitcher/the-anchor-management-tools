import { formatDateInLondon } from '@/lib/dateUtils'
import { ALCOHOL_SLOTS } from './documents/alcohol-sales-authorisation'
import { findLiveAlcoholAuthorisation, loadAlcoholAuthorisation } from './alcohol-authorisation'
import { prepareSigningDocument } from './prepare'
import { createSigningRequest, type CreateSigningRequestResult, type SigningPartyInput } from './service'
import type { SigningStaffUser } from './staff'
import { workerParty, type StaffEmployee } from './staff-employee'
import { ALCOHOL_SALES_AUTHORISATION_TITLE } from './staff-handbook-wording'

/**
 * Build and send the alcohol sales authorisation: the one core behind the DPS's button
 * (sendAlcoholSalesAuthorisation, which checks the logged-in user is the DPS first) and the
 * automatic send for a new starter or a worker turning 18 (src/lib/signing/new-starter.ts, which
 * signs in the DPS's name under his standing authorisation). Not a server action: the DPS rule
 * for the button is in the action, and this is not callable from a browser or MCP.
 *
 * `sender` signs for the business and must be the DPS. Refused while there is no email on the
 * record, while one is already out or signed (one per worker), or while it would print a blank.
 */

export type IssueAlcoholOutcome =
  | { status: 'refused'; error: string }
  | { status: 'sent'; result: CreateSigningRequestResult }

export async function issueAlcoholAuthorisation(input: {
  employee: StaffEmployee
  sender: SigningStaffUser
  onRequestStarting?: () => void
}): Promise<IssueAlcoholOutcome> {
  const { employee, sender } = input
  if (!employee.email_address?.trim()) {
    return { status: 'refused', error: 'There is no email address on their record. Add one first, so they can sign it.' }
  }

  const live = await findLiveAlcoholAuthorisation(employee.employee_id)
  if (live) {
    return {
      status: 'refused',
      error:
        live === 'signed'
          ? 'An alcohol sales authorisation has already been signed for this person.'
          : 'An alcohol sales authorisation has already been sent and is waiting to be signed.',
    }
  }

  const built = await loadAlcoholAuthorisation(employee.employee_id)
  if (!built) return { status: 'refused', error: 'Employee not found.' }
  if (built.missing.length > 0) {
    return { status: 'refused', error: `Add these to the employee record first, so the authorisation has no blanks: ${built.missing.join('; ')}.` }
  }

  const parties: SigningPartyInput[] = [workerParty(employee)]
  const prepared = await prepareSigningDocument({
    source: { html: built.html, profile: 'a4_css_page', slots: ALCOHOL_SLOTS, hasInitials: false },
    mode: 'sign',
    parties: parties.map((party) => ({ role: party.role, name: party.name })),
    sender: { name: sender.name, position: sender.position },
  })

  input.onRequestStarting?.()
  const result = await createSigningRequest({
    kind: 'alcohol_sales_authorisation',
    subjectId: employee.employee_id,
    title: ALCOHOL_SALES_AUTHORISATION_TITLE,
    summary: `Your authorisation to sell and supply alcohol at The Anchor, dated ${formatDateInLondon(built.agreementDate, { day: 'numeric', month: 'long', year: 'numeric' })}. It sets out the conditions you must follow.`,
    pdf: prepared.pdf,
    render: prepared.render,
    parties,
    createdBy: sender.id,
    createdByName: sender.name,
    createdByPosition: sender.position,
    context: { authorisation_date: built.agreementDate },
  })
  return { status: 'sent', result }
}
