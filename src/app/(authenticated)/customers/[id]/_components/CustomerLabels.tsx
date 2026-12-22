'use client'

import { useCallback } from 'react'
import { Alert } from '@/ds'
import { CustomerLabelSelector } from '@/components/features/customers/CustomerLabelSelector'
import { CustomerLabelDisplay } from '@/components/features/customers/CustomerLabelDisplay'
import type { CustomerLabel, CustomerLabelAssignment } from '@/app/actions/customer-labels'

interface CustomerLabelsProps {
  customerId: string
  /** customers edit or manage: the editor. Anyone else sees the labels read-only. */
  canEdit: boolean
  assignments: CustomerLabelAssignment[]
  /** Every label, for the editor; empty when the editor is not shown. */
  availableLabels: CustomerLabel[]
  error: string | null
}

export function CustomerLabels({
  customerId,
  canEdit,
  assignments,
  availableLabels,
  error,
}: CustomerLabelsProps): React.JSX.Element {
  // Stable, so the selector's load effect (which lists this callback) does not run on every
  // render. Saving a label revalidates the page, which brings the new assignments as props.
  const handleLabelsChange = useCallback((_labels: CustomerLabelAssignment[]) => {}, [])

  if (error) {
    return (
      <Alert tone="danger" size="sm">
        Labels could not be loaded: {error}
      </Alert>
    )
  }

  if (canEdit) {
    return (
      <CustomerLabelSelector
        customerId={customerId}
        canEdit
        initialLabels={availableLabels}
        initialAssignments={assignments}
        onLabelsChange={handleLabelsChange}
      />
    )
  }

  if (assignments.length === 0) {
    return <p className="text-sm text-text-soft italic">No labels</p>
  }

  return <CustomerLabelDisplay assignments={assignments} />
}
