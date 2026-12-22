import type { CustomerLabelAssignment } from '@/app/actions/customer-labels'
import { LabelChip } from '@/ds'

interface CustomerLabelDisplayProps {
  assignments: CustomerLabelAssignment[]
}

export function CustomerLabelDisplay({ assignments }: CustomerLabelDisplayProps) {
  if (!assignments || assignments.length === 0) {
    return null
  }

  return (
    <div className="flex flex-wrap gap-1">
      {assignments.map((assignment) => {
        const label = assignment.label
        if (!label) return null

        return (
          <LabelChip
            key={assignment.id}
            name={label.name}
            color={label.color}
            autoAssigned={assignment.auto_assigned}
            size="sm"
          />
        )
      })}
    </div>
  )
}
