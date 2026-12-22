'use client'

import { memo } from 'react'
import { Card, CardBody, CardHeader, Checkbox, Field, Fieldset, Input, Textarea } from '@/ds'
import { useSetupSlice, type SetupSectionProps } from './setup-store'

/** Section 1: the employee's own details. Everyone added here starts as Active. */
export const EmployeeDetailsSection = memo(function EmployeeDetailsSection({ store, onChange }: SetupSectionProps) {
  const [employee, update] = useSetupSlice(store, 'employee', onChange)

  return (
    <Card>
      <CardHeader
        title="Employee Details"
        subtitle="They are added as Active. To have them fill in their own details instead, go back and choose Invite."
      />
      <CardBody className="grid gap-4 sm:grid-cols-2">
        <Field label="First Name" required>
          <Input value={employee.first_name} onChange={(e) => update('first_name', e.target.value)} />
        </Field>
        <Field label="Last Name" required>
          <Input value={employee.last_name} onChange={(e) => update('last_name', e.target.value)} />
        </Field>
        <Field
          label="Preferred Name"
          className="sm:col-span-2"
          hint="Optional. What the team calls this person. Used everywhere in the app. Their legal name is still used for contracts and payroll."
        >
          <Input value={employee.preferred_name} onChange={(e) => update('preferred_name', e.target.value)} placeholder="e.g. Mandy" />
        </Field>
        <Field label="Email Address" required>
          <Input type="email" value={employee.email_address} onChange={(e) => update('email_address', e.target.value)} />
        </Field>
        <Field label="Job Title" required>
          <Input value={employee.job_title} onChange={(e) => update('job_title', e.target.value)} />
        </Field>

        <Field label="Employment Start Date" required>
          <Input type="date" value={employee.employment_start_date} onChange={(e) => update('employment_start_date', e.target.value)} />
        </Field>
        <Field label="Employment End Date">
          <Input type="date" value={employee.employment_end_date} onChange={(e) => update('employment_end_date', e.target.value)} />
        </Field>

        <Field label="Date of Birth">
          <Input type="date" value={employee.date_of_birth} onChange={(e) => update('date_of_birth', e.target.value)} />
        </Field>
        <Field label="First Shift Date" hint="For office use (can be set later).">
          <Input type="date" value={employee.first_shift_date} onChange={(e) => update('first_shift_date', e.target.value)} />
        </Field>

        <Field label="Telephone">
          <Input value={employee.phone_number} onChange={(e) => update('phone_number', e.target.value)} placeholder="e.g. 01372..." />
        </Field>
        <Field label="Mobile">
          <Input value={employee.mobile_number} onChange={(e) => update('mobile_number', e.target.value)} placeholder="e.g. 07..." />
        </Field>

        <Field label="Post Code">
          <Input value={employee.post_code} onChange={(e) => update('post_code', e.target.value)} placeholder="e.g. KT..." />
        </Field>
        <Field label="Uniform Preference" hint="Optional (e.g. branded t-shirt, own clothes).">
          <Input value={employee.uniform_preference} onChange={(e) => update('uniform_preference', e.target.value)} />
        </Field>

        <Field label="Address" className="sm:col-span-2">
          <Textarea value={employee.address} onChange={(e) => update('address', e.target.value)} rows={3} />
        </Field>

        <Fieldset legend="Keyholder Status" hint="Mark if keys have been issued.">
          <Checkbox
            checked={employee.keyholder_status}
            onChange={(checked) => update('keyholder_status', checked)}
            label="Employee is a keyholder"
          />
        </Fieldset>
      </CardBody>
    </Card>
  )
})
