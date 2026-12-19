'use client'

import { useState } from 'react'

import { Alert, Button, Field, Modal, Select, Textarea, toast } from '@/ds'
import { setContactEligibility, setContactEligibilityBulk } from '@/app/actions/marketing-contacts'
import { suggestSubscriberType } from '@/lib/email/marketing/subscriber-type'
import type {
  BusinessContact,
  EligibilityStatus,
  MarketingBasis,
  SubscriberType,
} from '@/types/marketing'

import {
  MARKETING_BASIS_LABELS,
  SUBSCRIBER_SUGGESTION_TONES,
  SUBSCRIBER_TYPE_LABELS,
} from '../_shared/marketing-ui'

interface EligibilityModalProps {
  /** One contact, or a selection being reviewed together. */
  contacts: BusinessContact[]
  onClose: () => void
  onSaved: () => void
}

const ELIGIBILITY_OPTIONS = [
  { value: 'eligible', label: 'Eligible, we can email them' },
  { value: 'excluded', label: 'Excluded, do not email them' },
  { value: 'pending_review', label: 'Leave waiting for review' },
]

const SUBSCRIBER_TYPE_OPTIONS = (['corporate', 'individual', 'unknown'] as SubscriberType[]).map(
  (value) => ({ value, label: SUBSCRIBER_TYPE_LABELS[value] }),
)

const BASIS_OPTIONS = [
  { value: '', label: 'Not chosen yet' },
  ...(['legitimate_interest', 'consent', 'soft_opt_in'] as MarketingBasis[]).map((value) => ({
    value,
    label: MARKETING_BASIS_LABELS[value],
  })),
]

/** A bulk review starts with nothing chosen, so the decision is always a deliberate one. */
const BULK_ELIGIBILITY_OPTIONS = [{ value: '', label: 'Choose one' }, ...ELIGIBILITY_OPTIONS]

interface FieldErrors {
  eligibilityStatus?: string
  marketingBasis?: string
  basisEvidence?: string
}

interface RowFailure {
  id: string
  email: string
  error: string
}

export function EligibilityModal({ contacts, onClose, onSaved }: EligibilityModalProps) {
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [failures, setFailures] = useState<RowFailure[]>([])
  const [savedCount, setSavedCount] = useState(0)
  const isBulk = contacts.length > 1
  const contact = contacts[0]
  // A bulk review starts blank rather than inheriting the first contact's answers, so nobody
  // applies one row's evidence to thirty others without noticing.
  const [form, setForm] = useState({
    eligibilityStatus: (isBulk ? '' : contact.eligibilityStatus) as EligibilityStatus | '',
    subscriberType: isBulk ? ('corporate' as const) : contact.subscriberType,
    marketingBasis: isBulk ? '' : contact.marketingBasis ?? '',
    basisEvidence: isBulk ? '' : contact.basisEvidence ?? '',
    note: isBulk ? '' : contact.eligibilityNote ?? '',
  })
  const anyFreemail = contacts.some((item) => item.isFreemail)

  // Suggestions, not decisions. Shown with their reason so the reviewer can disagree.
  const suggestions = contacts.map((item) =>
    suggestSubscriberType({
      companyName: item.companyName,
      email: item.email,
      isFreemail: item.isFreemail,
    }),
  )
  const clearCorporate = suggestions.filter(
    (item) => item.suggestion === 'corporate' && item.confidence === 'high',
  ).length

  const markingEligible = form.eligibilityStatus === 'eligible'

  function update<K extends keyof typeof form>(field: K, value: (typeof form)[K]) {
    setForm((prev) => ({ ...prev, [field]: value }))
    setErrors((prev) => ({ ...prev, [field]: undefined }))
    setSaveError(null)
  }

  /** The same rules the service applies, checked first so nobody gets "0 updated". */
  function validate(): FieldErrors {
    const next: FieldErrors = {}
    if (!form.eligibilityStatus) next.eligibilityStatus = 'Choose whether we can email them.'
    if (form.eligibilityStatus === 'eligible') {
      if (!form.marketingBasis) next.marketingBasis = 'Choose the lawful basis for emailing them.'
      if (!form.basisEvidence.trim()) {
        next.basisEvidence = 'Say where the address came from and how you checked.'
      }
    }
    return next
  }

  async function handleSave() {
    if (saving) return
    const fieldErrors = validate()
    setErrors(fieldErrors)
    if (Object.values(fieldErrors).some(Boolean) || !form.eligibilityStatus) return

    setSaving(true)
    setSaveError(null)
    const payload = {
      eligibilityStatus: form.eligibilityStatus,
      subscriberType: form.subscriberType,
      marketingBasis: form.marketingBasis ? (form.marketingBasis as MarketingBasis) : null,
      basisEvidence: form.basisEvidence.trim() || null,
      note: form.note.trim() || null,
    }

    // Only the contacts still to do: after a partial failure, a retry does not rewrite the
    // ones that already saved.
    const targets = failures.length
      ? contacts.filter((item) => failures.some((failure) => failure.id === item.id))
      : contacts

    let result:
      | Awaited<ReturnType<typeof setContactEligibilityBulk>>
      | Awaited<ReturnType<typeof setContactEligibility>>
    try {
      result =
        targets.length > 1
          ? await setContactEligibilityBulk(targets.map((item) => item.id), payload)
          : await setContactEligibility(targets[0].id, payload)
    } catch {
      result = { error: 'Could not reach the server. Check your connection and try again.' }
    }
    setSaving(false)

    if (result.error) {
      setSaveError(result.error)
      return
    }

    const rowFailures =
      result.data && 'failures' in result.data ? result.data.failures : []
    if (rowFailures.length > 0) {
      const emailById = new Map(contacts.map((item) => [item.id, item.email]))
      setSavedCount((prev) => prev + (targets.length - rowFailures.length))
      setFailures(
        rowFailures.map((failure) => ({
          id: failure.id,
          email: emailById.get(failure.id) ?? failure.id,
          error: failure.error,
        })),
      )
      return
    }

    const total = savedCount + targets.length
    toast.success(isBulk ? `Eligibility saved for ${total} contacts.` : 'Eligibility saved.')
    onSaved()
  }

  // Closing after a partial save still refreshes the list, because some rows did change.
  const handleClose = savedCount > 0 ? onSaved : onClose

  return (
    <Modal
      open
      onClose={handleClose}
      title={isBulk ? `Set Eligibility for ${contacts.length} Contacts` : 'Set Eligibility'}
      width="lg"
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {savedCount > 0 ? 'Close' : 'Cancel'}
          </Button>
          <Button variant="primary" onClick={handleSave} loading={saving}>
            {failures.length > 0
              ? `Try Again for ${failures.length} ${failures.length === 1 ? 'Contact' : 'Contacts'}`
              : isBulk
                ? `Save for ${contacts.length} Contacts`
                : 'Save Eligibility'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {saveError && (
          <Alert tone="danger" size="sm" title="Eligibility not saved">
            <span className="break-words">{saveError}</span>
          </Alert>
        )}

        {failures.length > 0 && (
          <Alert
            tone="danger"
            title={`${failures.length} could not be saved${savedCount > 0 ? `, ${savedCount} saved` : ''}`}
          >
            <ul className="space-y-1">
              {failures.map((failure) => (
                <li key={failure.id} className="min-w-0 break-words">
                  <span className="font-medium break-all">{failure.email}</span>: {failure.error}
                </li>
              ))}
            </ul>
            <p className="mt-2">Fix the details below and try again for these contacts only.</p>
          </Alert>
        )}

        <div className="min-w-0">
          {isBulk ? (
            <p className="font-medium text-text">
              Applying one decision to {contacts.length} selected contacts.
            </p>
          ) : (
            <>
              <p className="font-medium text-text break-all">{contact.email}</p>
              {contact.companyName && (
                <p className="text-sm text-text-muted">{contact.companyName}</p>
              )}
            </>
          )}
        </div>

        {isBulk ? (
          clearCorporate > 0 && (
            <Alert tone="info" title="What the names suggest">
              {clearCorporate} of the {contacts.length} selected look like limited companies or
              public bodies, which can be emailed without asking first. The rest need a look.
              This is a hint from the company name only, so it is worth a glance before saving.
            </Alert>
          )
        ) : (
          <Alert
            tone={SUBSCRIBER_SUGGESTION_TONES[suggestions[0].confidence]}
            title={
              suggestions[0].suggestion === 'corporate'
                ? 'Suggested: a company'
                : 'Suggested: check this one'
            }
          >
            {suggestions[0].reason}
          </Alert>
        )}

        <Alert tone="info" title="Why we ask">
          A limited company can be emailed without asking first, a sole trader cannot, and the
          email address alone does not tell you which one you are looking at. Someone has to
          check and record what they found.
        </Alert>

        {anyFreemail && (
          <Alert tone="warning" title={isBulk ? 'Some of these are free-mail addresses' : 'This is a free-mail address'}>
            A Gmail or Outlook address is often a sole trader rather than a company. Worth a
            quick check before marking them eligible.
          </Alert>
        )}

        <Field label="Can we email them?" error={errors.eligibilityStatus}>
          <Select
            options={isBulk ? BULK_ELIGIBILITY_OPTIONS : ELIGIBILITY_OPTIONS}
            value={form.eligibilityStatus}
            onChange={(event) =>
              update('eligibilityStatus', event.target.value as EligibilityStatus | '')
            }
            fullWidth
          />
        </Field>

        <Field label="What kind of subscriber is this?">
          <Select
            options={SUBSCRIBER_TYPE_OPTIONS}
            value={form.subscriberType}
            onChange={(event) => update('subscriberType', event.target.value as SubscriberType)}
            fullWidth
          />
        </Field>

        <Field
          label="On what basis?"
          hint="Legitimate interest suits a company we already deal with. Consent means they asked to hear from us."
          required={markingEligible}
          error={errors.marketingBasis}
        >
          <Select
            options={BASIS_OPTIONS}
            value={form.marketingBasis}
            onChange={(event) => update('marketingBasis', event.target.value)}
            fullWidth
          />
        </Field>

        <Field
          label="Evidence"
          hint="Where the address came from and how you checked. For example: Companies House number 12345678, met at the Chamber of Commerce breakfast."
          required={markingEligible}
          error={errors.basisEvidence}
        >
          <Textarea
            value={form.basisEvidence}
            onChange={(event) => update('basisEvidence', event.target.value)}
            rows={3}
            fullWidth
          />
        </Field>

        <Field label="Note" hint="Anything else the next person should know.">
          <Textarea
            value={form.note}
            onChange={(event) => update('note', event.target.value)}
            rows={2}
            fullWidth
          />
        </Field>

        {markingEligible && (
          <p className="text-sm text-text-muted">
            Marking someone eligible means they can be included in a campaign audience. It does
            not email them on its own.
          </p>
        )}
      </div>
    </Modal>
  )
}
