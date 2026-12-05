'use client'

import { useEffect, useState } from 'react'
import { Alert, Button, Card, ConfirmDialog, Field, Input, Segmented, Select, SubHeading } from '@/ds'
import { getClientContactsForSigning } from '@/app/actions/signing-upload-client'
import type { ClientContactForSigning } from '@/lib/signing/uploads/client-link'
import { SIGNER_COLOUR_CLASSES } from '@/lib/signing/uploads/fields'
import { MAX_RECIPIENTS } from '@/lib/signing/uploads/limits'
import type { SigningBrand } from '@/lib/signing/types'
import type { DraftField, DraftRecipient, UploadSignerRole } from '@/lib/signing/uploads/types'
import { BRAND_LABEL } from './UploadStep'
import {
  addRecipient,
  countFieldsFor,
  recipientDisplayName,
  signerColourName,
  updateRecipient,
  validateRecipients,
} from './wizard-state'

const ROLE_OPTIONS: Array<{ value: UploadSignerRole; label: string }> = [
  { value: 'client', label: 'Client' },
  { value: 'supplier', label: 'Supplier' },
  { value: 'customer', label: 'Customer' },
]

const SIGNING_AS_OPTIONS = [
  { id: 'individual', label: 'Private individual' },
  { id: 'company', label: 'For a company' },
]

function isRole(value: string): value is UploadSignerRole {
  return value === 'client' || value === 'supplier' || value === 'customer'
}

interface SignersStepProps {
  brand: SigningBrand
  recipients: DraftRecipient[]
  /** Only used to say how many fields go when someone is removed. */
  fields: DraftField[]
  /** The client the document is linked to, if any. Its contacts can be picked as signers. */
  vendorId?: string | null
  onChange: (recipients: DraftRecipient[]) => void
  /** Removes the person and their fields. The wizard owns both lists. */
  onRemove: (key: string) => void
  onBack: () => void
  onContinue: () => void
}

/** Step 2: who signs. The owner is always first and fixed; outside signers are added here. */
export function SignersStep({ brand, recipients, fields, vendorId, onChange, onRemove, onBack, onContinue }: SignersStepProps): React.JSX.Element {
  const [touched, setTouched] = useState<Set<string>>(new Set())
  const [attempted, setAttempted] = useState(false)
  const [removing, setRemoving] = useState<DraftRecipient | null>(null)

  const [contacts, setContacts] = useState<ClientContactForSigning[]>([])
  const [contactsError, setContactsError] = useState(false)

  useEffect(() => {
    setContacts([])
    setContactsError(false)
    if (!vendorId) return
    let cancelled = false
    void getClientContactsForSigning(vendorId)
      .then((result) => {
        if (cancelled) return
        if (result.error || !result.data) {
          setContactsError(true)
          return
        }
        setContacts(result.data)
      })
      .catch(() => {
        if (!cancelled) setContactsError(true)
      })
    return () => {
      cancelled = true
    }
  }, [vendorId])

  const contactOptions = contacts.map((contact) => ({
    value: contact.id,
    label: `${contact.name?.trim() || contact.email}${contact.role ? `, ${contact.role}` : ''} (${contact.email})`,
  }))

  function pickContact(recipient: DraftRecipient, contactId: string): void {
    const contact = contacts.find((entry) => entry.id === contactId)
    if (!contact) return
    onChange(
      updateRecipient(recipients, recipient.key, {
        // A contact with no name keeps whatever name was already typed.
        name: contact.name?.trim() || recipient.name,
        email: contact.email,
        contactId: contact.id,
      })
    )
  }

  const errors = validateRecipients(recipients)
  const atMaximum = recipients.length >= MAX_RECIPIENTS

  function touch(key: string, field: string): void {
    setTouched((previous) => new Set(previous).add(`${key}:${field}`))
  }

  function shown(key: string, field: 'name' | 'email' | 'companyName'): string | undefined {
    if (!attempted && !touched.has(`${key}:${field}`)) return undefined
    return errors[key]?.[field]
  }

  function handleContinue(): void {
    setAttempted(true)
    if (recipients.length === 0 || Object.keys(errors).length > 0) return
    onContinue()
  }

  function askToRemove(recipient: DraftRecipient): void {
    if (countFieldsFor(fields, recipient.key) === 0) {
      onRemove(recipient.key)
      return
    }
    setRemoving(recipient)
  }

  const removingCount = removing ? countFieldsFor(fields, removing.key) : 0

  return (
    <Card>
      <div className="flex flex-col gap-5">
        <div>
          <SubHeading as="h3" className="text-base">Step 2: Who signs?</SubHeading>
          <p className="mt-1 text-ui text-text-muted">
            Add everyone who has to sign. Each person gets their own link by email. You sign first.
          </p>
        </div>

        <div className="flex items-center gap-3 rounded-default border border-border bg-surface-2 p-4">
          <span className={`h-3 w-3 shrink-0 rounded-full ${SIGNER_COLOUR_CLASSES.neutral.dot}`} aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-ui font-semibold text-text">{`You, for ${BRAND_LABEL[brand]}`}</p>
            <p className="text-xs text-text-soft">You sign your part before the document is sent.</p>
          </div>
        </div>

        {vendorId && contactsError && (
          <Alert tone="warning">The contacts for this client could not be loaded. You can still type each signer in.</Alert>
        )}

        {recipients.length === 0 && (
          <Alert tone="info">Add at least one person who has to sign.</Alert>
        )}

        <ul className="flex flex-col gap-4">
          {recipients.map((recipient) => {
            const colour = SIGNER_COLOUR_CLASSES[signerColourName(recipients, recipient.key)]
            const name = recipientDisplayName(recipient)
            return (
              <li key={recipient.key} className="flex flex-col gap-4 rounded-default border border-border p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className={`h-3 w-3 shrink-0 rounded-full ${colour.dot}`} aria-hidden="true" />
                    <p className="truncate text-ui font-semibold text-text">{`Signer ${recipient.order}`}</p>
                  </div>
                  <Button variant="ghost" size="sm" aria-label={`Remove ${name}`} onClick={() => askToRemove(recipient)}>
                    Remove
                  </Button>
                </div>

                {contactOptions.length > 0 && (
                  <Field label="Pick From Client Contacts" hint="Fills in the name and email address below.">
                    <Select
                      value={recipient.contactId ?? ''}
                      placeholder="Choose a contact"
                      options={contactOptions}
                      onChange={(event) => pickContact(recipient, event.target.value)}
                    />
                  </Field>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Full name" required error={shown(recipient.key, 'name')}>
                    <Input
                      value={recipient.name}
                      autoComplete="off"
                      onChange={(event) => onChange(updateRecipient(recipients, recipient.key, { name: event.target.value }))}
                      onBlur={() => touch(recipient.key, 'name')}
                    />
                  </Field>
                  <Field label="Email address" required error={shown(recipient.key, 'email')}>
                    <Input
                      type="email"
                      value={recipient.email}
                      autoComplete="off"
                      onChange={(event) => onChange(updateRecipient(recipients, recipient.key, { email: event.target.value, contactId: null }))}
                      onBlur={() => touch(recipient.key, 'email')}
                    />
                  </Field>
                  <Field label="Their role">
                    <Select
                      value={recipient.role}
                      options={ROLE_OPTIONS}
                      onChange={(event) => {
                        const role = event.target.value
                        if (isRole(role)) onChange(updateRecipient(recipients, recipient.key, { role }))
                      }}
                    />
                  </Field>
                  <div className="flex flex-col gap-1.5">
                    <span id={`signing-as-${recipient.key}`} className="text-xs font-medium uppercase tracking-wider text-text-muted">
                      Signing as
                    </span>
                    <Segmented
                      options={SIGNING_AS_OPTIONS}
                      value={recipient.signingForCompany ? 'company' : 'individual'}
                      aria-labelledby={`signing-as-${recipient.key}`}
                      onChange={(id) =>
                        onChange(
                          updateRecipient(recipients, recipient.key, {
                            signingForCompany: id === 'company',
                            companyName: id === 'company' ? recipient.companyName ?? '' : null,
                          })
                        )
                      }
                    />
                  </div>
                </div>

                {recipient.signingForCompany && (
                  <Field label="Company name" required error={shown(recipient.key, 'companyName')}>
                    <Input
                      value={recipient.companyName ?? ''}
                      autoComplete="off"
                      onChange={(event) => onChange(updateRecipient(recipients, recipient.key, { companyName: event.target.value }))}
                      onBlur={() => touch(recipient.key, 'companyName')}
                    />
                  </Field>
                )}
              </li>
            )
          })}
        </ul>

        <div className="flex flex-col items-start gap-1">
          <Button variant="secondary" onClick={() => onChange(addRecipient(recipients))} disabled={atMaximum}>
            Add Another Signer
          </Button>
          {atMaximum && <p className="text-xs text-text-soft">{`You can add up to ${MAX_RECIPIENTS} people.`}</p>}
        </div>

        <div className="flex justify-between gap-3">
          <Button variant="secondary" onClick={onBack}>
            Back
          </Button>
          <Button onClick={handleContinue}>Continue</Button>
        </div>
      </div>

      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const target = removing
          setRemoving(null)
          if (target) onRemove(target.key)
        }}
        title="Remove This Signer"
        message={
          removing
            ? `${recipientDisplayName(removing)} has ${removingCount} ${removingCount === 1 ? 'field' : 'fields'} on the document. Removing them also removes ${removingCount === 1 ? 'that field' : 'those fields'}.`
            : undefined
        }
        confirmLabel="Remove"
        cancelLabel="Cancel"
        tone="danger"
      />
    </Card>
  )
}
