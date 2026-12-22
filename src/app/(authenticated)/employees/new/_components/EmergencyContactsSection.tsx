'use client'

import { memo } from 'react'
import { Alert, Card, CardBody, CardHeader, Field, Input, Textarea } from '@/ds'
import type { EmergencyContactDraft } from '@/lib/employees/new-employee-setup'
import { useSetupSlice, type SetupSectionProps } from './setup-store'

function ContactCard({
  title,
  contact,
  onField,
}: {
  title: string
  contact: EmergencyContactDraft
  onField: (field: keyof EmergencyContactDraft, value: string) => void
}) {
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody className="grid gap-4 sm:grid-cols-2">
        <Field label="Name">
          <Input value={contact.name} onChange={(e) => onField('name', e.target.value)} />
        </Field>
        <Field label="Relationship">
          <Input value={contact.relationship} onChange={(e) => onField('relationship', e.target.value)} />
        </Field>
        <Field label="Telephone">
          <Input value={contact.phone_number} onChange={(e) => onField('phone_number', e.target.value)} />
        </Field>
        <Field label="Mobile">
          <Input value={contact.mobile_number} onChange={(e) => onField('mobile_number', e.target.value)} />
        </Field>
        <Field label="Address" className="sm:col-span-2">
          <Textarea value={contact.address} onChange={(e) => onField('address', e.target.value)} rows={2} />
        </Field>
      </CardBody>
    </Card>
  )
}

export const EmergencyContactsSection = memo(function EmergencyContactsSection({ store, onChange }: SetupSectionProps) {
  const [contacts, update] = useSetupSlice(store, 'emergency_contacts', onChange)

  return (
    <div className="space-y-6">
      <Alert tone="info">
        Add at least one contact who can be reached quickly in an emergency. A primary contact needs a name and a
        telephone or mobile number.
      </Alert>

      <div className="grid gap-6 lg:grid-cols-2">
        <ContactCard
          title="Primary Contact"
          contact={contacts.primary}
          onField={(field, value) => update('primary', { ...contacts.primary, [field]: value })}
        />
        <ContactCard
          title="Secondary Contact"
          contact={contacts.secondary}
          onField={(field, value) => update('secondary', { ...contacts.secondary, [field]: value })}
        />
      </div>
    </div>
  )
})
