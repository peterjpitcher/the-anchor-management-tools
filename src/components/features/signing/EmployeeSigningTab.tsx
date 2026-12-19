'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, Dropdown, DropdownItem, Input, Modal, Textarea, toast } from '@/ds'
import {
  sendAlcoholSalesAuthorisation,
  sendEmploymentAgreement,
  sendKeyholderAgreement,
  sendStaffHandbook,
  sendStaffTemplateDocument,   type SendResult,
} from '@/app/actions/signing-staff'
import type { SigningDocumentSummary } from '@/lib/signing/service'
import { failedDeliveryToasts } from './delivery-outcome'
import { SignaturePanel } from './SignaturePanel'

type StaffKind =
  | 'employment_agreement'
  | 'keyholder_agreement'
  | 'staff_handbook'
  | 'alcohol_sales_authorisation'
  | 'terms_variation' | 'deduction_consent' | 'working_time_opt_out' | 'guardian_consent'

const KIND_COPY: Record<StaffKind, { menu: string; title: string; description: string; confirm: string }> = {
  employment_agreement: {
    menu: 'Worker Agreement',
    title: 'Send the Worker Agreement',
    description: 'The zero-hours casual worker agreement, built from this record as it stands now.',
    confirm: 'Send Agreement',
  },
  keyholder_agreement: {
    menu: 'Keyholder Agreement',
    title: 'Send the Keyholder Agreement',
    description: 'How they look after the keys and access items they are given. You get the signed copy, then hand over the keys.',
    confirm: 'Send Agreement',
  },
  staff_handbook: {
    menu: 'Staff Handbook',
    title: 'Send the Staff Handbook and Privacy Notice',
    description: 'The handbook and privacy notice. They confirm they have read them online; nobody signs for the business.',
    confirm: 'Send Handbook',
  },
  alcohol_sales_authorisation: {
    menu: 'Alcohol Sales Authorisation',
    title: 'Send the Alcohol Sales Authorisation',
    description: 'Authorises them to sell alcohol. Only the Designated Premises Supervisor (Billy Summers) can send it, from his own login, and it is signed for the business in his name.',
    confirm: 'Send Authorisation',
  },
  terms_variation: {
    menu: 'Change to Terms',
    title: 'Send a Change to Terms',
    description: 'A pay rise, a new role or a change of hours, for the worker to agree.',
    confirm: 'Send Change',
  },
  deduction_consent: {
    menu: 'Wage Deduction Consent',
    title: 'Ask for Consent to a Wage Deduction',
    description: 'The law needs this agreed in writing before anything is taken from wages.',
    confirm: 'Send for Consent',
  },
  working_time_opt_out: {
    menu: '48-Hour Week Opt-Out',
    title: 'Offer the 48-Hour Week Opt-Out',
    description: 'The worker chooses whether to give up the 48-hour average weekly limit. They can say no.',
    confirm: 'Send Opt-Out',
  },
  guardian_consent: {
    menu: 'Parent or Guardian Consent',
    title: 'Ask a Parent or Guardian for Consent',
    description: 'For a worker under 18. The link goes to the parent or guardian, not the worker.',
    confirm: 'Send for Consent',
  },
}

export interface EmployeeSigningTabProps {
  employeeId: string
  /** True, false, or null when we hold no date of birth. */
  isUnder18: boolean | null
  hasEmail: boolean
  /** The parent or guardian on the record, to start the boxes with (editable in Personal Details). */
  guardianName?: string | null
  guardianEmail?: string | null
  /** True when they are marked as a keyholder. The keyholder agreement is only offered then. */
  isKeyholder?: boolean
  documents: SigningDocumentSummary[]
  canSend: boolean
  /** Why the list could not be loaded, if it could not. */
  loadError?: string | null
  /**
   * Why nothing new can be sent (a former employee). The page also passes canSend false; this
   * says why, so the missing button is not a mystery.
   */
  closedReason?: string | null
  /** Called after a send, so the tab's loader reads the list again. Left out, the page refreshes. */
  onChanged?: () => void
}

/**
 * The employee page's signing tab: what has been sent and where it has got to, and the send
 * options for the five staff document kinds. Policies are sent to everyone at once from the
 * policies page, and listed here once sent.
 */
export function EmployeeSigningTab({ employeeId, isUnder18, hasEmail, guardianName: savedGuardianName, guardianEmail: savedGuardianEmail, isKeyholder = false, documents, canSend, loadError, closedReason, onChanged }: EmployeeSigningTabProps): React.JSX.Element {
  const router = useRouter()
  const refresh = (): void => (onChanged ? onChanged() : router.refresh())
  const [kind, setKind] = useState<StaffKind | null>(null)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [changeSummary, setChangeSummary] = useState('')
  const [effectiveDate, setEffectiveDate] = useState('')
  const [deductionDetails, setDeductionDetails] = useState('')
  const [guardianName, setGuardianName] = useState(savedGuardianName ?? '')
  const [guardianEmail, setGuardianEmail] = useState(savedGuardianEmail ?? '')

  const close = (): void => {
    if (pending) return
    setKind(null)
    setError(null)
  }

  const reportSent = (result: SendResult, sentKind: StaffKind): void => {
    // Only an email the provider definitely refused is called not sent. One we did not hear back
    // about may have reached them, and a new link would cancel the one they may be holding. The
    // toast names the document as the send menu does, as the other signing panels do.
    const problems = failedDeliveryToasts(result.deliveries, { noun: KIND_COPY[sentKind].menu })
    for (const problem of problems) toast[problem.kind](problem.message)
    if (problems.length > 0) return
    if (result.deliveries.some((delivery) => delivery.email_status === 'none')) {
      toast.success('Created. There is no email address, so use "Sign in Person".')
    } else {
      toast.success('Sent for signature.')
    }
  }

  const send = (): void => {
    if (!kind) return
    const sentKind = kind
    setError(null)
    startTransition(async () => {
      const guardian = { guardianName: guardianName.trim(), guardianEmail: guardianEmail.trim() }
      const result =
        kind === 'employment_agreement'
          ? await sendEmploymentAgreement({ employeeId, ...(isUnder18 ? guardian : {}) })
          : kind === 'keyholder_agreement'
            ? await sendKeyholderAgreement({ employeeId })
            : kind === 'staff_handbook'
            ? await sendStaffHandbook({ employeeId })
            : kind === 'alcohol_sales_authorisation'
            ? await sendAlcoholSalesAuthorisation({ employeeId })
            : kind === 'terms_variation'
            ? await sendStaffTemplateDocument({ kind, employeeId, changeSummary, effectiveDate })
            : kind === 'deduction_consent'
              ? await sendStaffTemplateDocument({ kind, employeeId, deductionDetails })
              : kind === 'working_time_opt_out'
                ? await sendStaffTemplateDocument({ kind, employeeId })
                : await sendStaffTemplateDocument({ kind, employeeId, ...guardian })
      if (result.mayHaveGone && result.error) {
        // It stopped after the request may have been created and emailed. Left open, the Send
        // button invites a second request, which cancels the link they may be holding. The
        // details are kept for a resend once staff have checked.
        toast.warning(result.error)
        setKind(null)
        refresh()
        return
      }
      if (result.error || !result.data) {
        setError(result.error ?? 'Could not send the document.')
        return
      }
      reportSent(result.data, sentKind)
      // The agreement went; the staff handbook that goes with it may not have.
      if ('handbookWarning' in result && typeof result.handbookWarning === 'string') toast.warning(result.handbookWarning)
      setKind(null)
      setChangeSummary('')
      setEffectiveDate('')
      setDeductionDetails('')
      setGuardianName('')
      setGuardianEmail('')
      refresh()
    })
  }

  // Offered to a keyholder with none out or signed. A declined, voided or expired one does not
  // count, so a fresh one can go. The server refuses a second one regardless.
  const hasLiveKeyholderAgreement = documents.some(
    (document) =>
      document.kind === 'keyholder_agreement' &&
      ['sent', 'part_signed', 'completed', 'superseded'].includes(document.status)
  )
  const offerKeyholderAgreement = isKeyholder && isUnder18 !== true && !hasLiveKeyholderAgreement

  // One authorisation per worker: offered while none is out or signed. The server also refuses
  // anyone but the Designated Premises Supervisor, and says so.
  const hasLiveAlcoholAuthorisation = documents.some(
    (document) =>
      document.kind === 'alcohol_sales_authorisation' &&
      ['sent', 'part_signed', 'completed', 'superseded'].includes(document.status)
  )
  // A handbook already waiting to be confirmed is not offered again.
  const hasOpenHandbook = documents.some(
    (document) => document.kind === 'staff_handbook' && ['sent', 'part_signed'].includes(document.status)
  )

  const needsGuardian = kind === 'guardian_consent' || (kind === 'employment_agreement' && isUnder18 === true)
  // Held after the dialog closes so its title does not blank during the exit fade.
  const [lastKind, setLastKind] = useState<StaffKind>('employment_agreement')
  const copy = KIND_COPY[kind ?? lastKind]

  const sendActions = canSend ? (
    <Dropdown
      width="auto"
      align="right"
      trigger={
        <Button type="button" size="sm" variant="primary">
          Send for Signature
        </Button>
      }
    >
      {(Object.keys(KIND_COPY) as StaffKind[])
        // The opt-out is not open to a worker under 18, and guardian consent is only for one.
        .filter((option) => !(option === 'working_time_opt_out' && isUnder18 === true))
        .filter((option) => !(option === 'guardian_consent' && isUnder18 === false))
        .filter((option) => option !== 'keyholder_agreement' || offerKeyholderAgreement)
        .filter((option) => option !== 'staff_handbook' || !hasOpenHandbook)
        .filter((option) => option !== 'alcohol_sales_authorisation' || !hasLiveAlcoholAuthorisation)
        .map((option) => (
          <DropdownItem
            key={option}
            onClick={() => {
              setKind(option)
              setLastKind(option)
            }}
          >
            {KIND_COPY[option].menu}
          </DropdownItem>
        ))}
    </Dropdown>
  ) : undefined

  // A failed load is never shown as "nothing sent yet", and nothing can be sent on top of it:
  // a document may already be out for signature that this screen cannot see.
  if (loadError) {
    return <Alert tone="danger" title="The signing records could not be loaded">{loadError}</Alert>
  }

  return (
    <div className="space-y-4">
      {closedReason ? <Alert tone="info">{closedReason}</Alert> : null}

      {!hasEmail && !closedReason ? (
        <Alert tone="info">
          There is no email address on this record, so nothing can be emailed. Send the document, then use &quot;Sign in Person&quot;.
        </Alert>
      ) : null}

      <SignaturePanel
        documents={documents}
        canSend={canSend}
        sendActions={sendActions}
        emptyText="Nothing has been sent to this person for signature yet."
        onChanged={onChanged}
      />

      <Modal
        open={kind !== null}
        onClose={close}
        title={copy.title}
        description={copy.description}
        footer={
          <>
            <Button variant="ghost" onClick={close} disabled={pending}>
              Cancel
            </Button>
            <Button variant="primary" loading={pending} onClick={send}>
              {copy.confirm}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {kind === 'employment_agreement' ? (
            <p className="text-sm text-text-muted">
              Check the job title, start date, address and hourly rate on this record first. The agreement is built
              from them, and a signed agreement cannot be changed: a correction means sending a new version.
            </p>
          ) : null}
          {kind === 'keyholder_agreement' ? (
            <p className="text-sm text-text-muted">
              Check the name, address and date of birth on this record first. The agreement is built from them, and a
              signed agreement cannot be changed. Hand over the keys only once you have the signed copy.
            </p>
          ) : null}
          {kind === 'alcohol_sales_authorisation' ? (
            <p className="text-sm text-text-muted">
              Only Billy Summers can send this, from his own login. Check the name on this record first, and make
              sure they have been trained in age checks, refusals and measures.
            </p>
          ) : null}
          {kind === 'terms_variation' ? (
            <>
              <Textarea
                label="What is changing"
                hint="Write it as the worker should read it. For example: Your hourly rate goes up from £12.21 to £12.71."
                rows={5}
                maxLength={4000}
                value={changeSummary}
                onChange={(event) => setChangeSummary(event.target.value)}
              />
              <Input label="Starts on" type="date" value={effectiveDate} onChange={(event) => setEffectiveDate(event.target.value)} />
            </>
          ) : null}
          {kind === 'deduction_consent' ? (
            <Textarea
              label="What may be deducted"
              hint="Say what for, how much or how it is worked out, and when. Only what is written here is covered."
              rows={6}
              maxLength={4000}
              value={deductionDetails}
              onChange={(event) => setDeductionDetails(event.target.value)}
            />
          ) : null}
          {kind === 'working_time_opt_out' && isUnder18 === null ? (
            <Alert tone="warning">Add a date of birth to this record first. A worker under 18 cannot opt out.</Alert>
          ) : null}
          {needsGuardian ? (
            <>
              {kind === 'employment_agreement' ? (
                <Alert tone="info">This worker is under 18, so a parent or guardian signs the agreement too.</Alert>
              ) : null}
              <Input label="Parent or guardian's full name" autoComplete="off" value={guardianName} onChange={(event) => setGuardianName(event.target.value)} />
              <Input label="Their email address" type="email" autoComplete="off" value={guardianEmail} onChange={(event) => setGuardianEmail(event.target.value)} />
            </>
          ) : null}
          {error ? <Alert tone="danger" role="alert">{error}</Alert> : null}
        </div>
      </Modal>
    </div>
  )
}
