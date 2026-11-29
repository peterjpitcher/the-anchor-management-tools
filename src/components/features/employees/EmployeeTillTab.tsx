'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, Card, CardBody, CardHeader, FormFooter, Input, Select, Switch, toast } from '@/ds'
import { updateTillStaffAccess, type TillStaffAccessSettings } from '@/app/actions/till-staff-access'
import type { TillRole } from '@/lib/till/staff'

interface EmployeeTillTabProps {
  employeeId: string
  settings: TillStaffAccessSettings | null
  /** Set when the settings could not be loaded. The form is then not shown, so a save cannot overwrite them with defaults. */
  loadError: string | null
}

const ROLE_OPTIONS: Array<{ value: TillRole; label: string }> = [
  { value: 'staff', label: 'Staff' },
  { value: 'supervisor', label: 'Supervisor' },
  { value: 'manager', label: 'Manager' },
]

/**
 * The Till panel on the employee page (OJ-EPOS spec part 2 section 15.9 item 2): their till role,
 * whether they can use the till, and, for a manager only, the phone the till texts approval links
 * to. The till picks changes up on its next staff sync.
 */
export default function EmployeeTillTab({ employeeId, settings, loadError }: EmployeeTillTabProps) {
  const router = useRouter()
  const [tillRole, setTillRole] = useState<TillRole>(settings?.tillRole ?? 'staff')
  const [isEnabled, setIsEnabled] = useState<boolean>(settings?.isEnabled ?? true)
  const [approvalPhone, setApprovalPhone] = useState<string>(settings?.approvalPhone ?? '')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  if (loadError || !settings) {
    return (
      <Alert tone="danger" title="Could not load till access">
        {loadError ?? 'Could not load till access. Refresh the page to try again.'}
      </Alert>
    )
  }

  const save = () => {
    setError(null)
    startTransition(async () => {
      try {
        const result = await updateTillStaffAccess({
          employeeId,
          tillRole,
          isEnabled,
          approvalPhone: tillRole === 'manager' ? approvalPhone : null,
        })
        if (result.error || !result.success) {
          setError(result.error ?? 'Could not save till access. Please try again.')
          return
        }
        toast.success('Till access saved.')
        router.refresh()
      } catch {
        setError('Could not save till access. Please try again.')
      }
    })
  }

  return (
    <Card>
      <CardHeader
        title="Till"
        subtitle="What they can do on the till. The till picks up a change on its next staff update."
      />
      <CardBody className="space-y-5">
        <Switch label="Can use the till" checked={isEnabled} onChange={setIsEnabled} />

        <Select
          label="Till role"
          name="till_role"
          value={tillRole}
          onChange={(event) => setTillRole(event.target.value as TillRole)}
          options={ROLE_OPTIONS}
        />

        {tillRole === 'manager' && (
          <Input
            label="Phone for till approvals"
            name="approval_phone"
            type="tel"
            autoComplete="off"
            value={approvalPhone}
            onChange={(event) => setApprovalPhone(event.target.value)}
            placeholder="07700 900123"
            hint="A mobile they have agreed to be texted on when the till needs a manager's approval. Leave blank for none."
          />
        )}

        {error && (
          <Alert tone="danger" title="Not saved">
            {error}
          </Alert>
        )}

        <FormFooter>
          <Button type="button" variant="primary" loading={pending} onClick={save}>
            Save till access
          </Button>
        </FormFooter>
      </CardBody>
    </Card>
  )
}
