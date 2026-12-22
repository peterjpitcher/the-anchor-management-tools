'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import {
  getCustomerLabels,
  getCustomerLabelAssignments,
  assignLabelToCustomer,
  removeLabelFromCustomer,
  type CustomerLabel,
  type CustomerLabelAssignment
} from '@/app/actions/customer-labels'
import { Button, Dropdown, DropdownItem, LabelChip, PageLoading, toast, Icon } from '@/ds'

interface CustomerLabelSelectorProps {
  customerId: string
  /** Without it the labels show as read-only chips: no remove buttons and no Add Label menu. */
  canEdit?: boolean
  onLabelsChange?: (labels: CustomerLabelAssignment[]) => void
  initialLabels?: CustomerLabel[]
  initialAssignments?: CustomerLabelAssignment[]
}

export function CustomerLabelSelector({
  customerId,
  canEdit = false,
  onLabelsChange,
  initialLabels,
  initialAssignments
}: CustomerLabelSelectorProps) {
  const [allLabels, setAllLabels] = useState<CustomerLabel[]>(initialLabels ?? [])
  const [customerLabels, setCustomerLabels] = useState<CustomerLabelAssignment[]>(initialAssignments ?? [])
  const [loading, setLoading] = useState(!(initialLabels && initialAssignments))
  const [assigningLabel, setAssigningLabel] = useState<string | null>(null)
  const [removingLabel, setRemovingLabel] = useState<string | null>(null)
  // Callers pass an inline arrow, a new function every render. Held in a ref so the load
  // effect below does not re-run (and refetch) on every parent render.
  const onLabelsChangeRef = useRef(onLabelsChange)
  onLabelsChangeRef.current = onLabelsChange

  const applyAssignments = useCallback((next: CustomerLabelAssignment[]) => {
    setCustomerLabels(next)
    onLabelsChangeRef.current?.(next)
  }, [])

  const loadData = useCallback(async () => {
    try {
      setLoading(true)
      const [labelsResult, assignmentsResult] = await Promise.all([
        getCustomerLabels(),
        getCustomerLabelAssignments(customerId)
      ])

      if (labelsResult.data) {
        setAllLabels(labelsResult.data)
      }
      if (assignmentsResult.data) {
        applyAssignments(assignmentsResult.data)
      }
    } catch (error) {
      console.error('Error loading labels:', error)
    } finally {
      setLoading(false)
    }
  }, [customerId, applyAssignments])

  async function handleAssignLabel(labelId: string) {
    setAssigningLabel(labelId)
    try {
      const result = await assignLabelToCustomer({
        customer_id: customerId,
        label_id: labelId
      })

      if (result.error) {
        toast.error(result.error)
      } else {
        toast.success('Label assigned')
        // The action only reports success, so add the assignment here rather than refetching
        // every label and assignment. The id is local; removal goes by label id.
        const label = allLabels.find((l) => l.id === labelId)
        applyAssignments([
          ...customerLabels,
          {
            id: `local-${labelId}`,
            customer_id: customerId,
            label_id: labelId,
            assigned_at: new Date().toISOString(),
            auto_assigned: false,
            label,
          },
        ])
      }
    } catch (error) {
      toast.error('Failed to assign label')
    } finally {
      setAssigningLabel(null)
    }
  }

  async function handleRemoveLabel(labelId: string) {
    setRemovingLabel(labelId)
    try {
      const result = await removeLabelFromCustomer(customerId, labelId)

      if (result.error) {
        toast.error(result.error)
      } else {
        toast.success('Label removed')
        applyAssignments(customerLabels.filter((assignment) => assignment.label_id !== labelId))
      }
    } catch (error) {
      toast.error('Failed to remove label')
    } finally {
      setRemovingLabel(null)
    }
  }

  const assignedLabelIds = new Set(customerLabels.map(cl => cl.label_id))
  const availableLabels = allLabels.filter(l => !assignedLabelIds.has(l.id))

  useEffect(() => {
    if (initialLabels && initialAssignments && initialAssignments.every(a => a.customer_id === customerId)) {
      // The caller already holds these, so there is nothing to tell it.
      setAllLabels(initialLabels)
      setCustomerLabels(initialAssignments)
      setLoading(false)
      return
    }

    void loadData()
  }, [customerId, initialAssignments, initialLabels, loadData])

  if (loading) {
    return <PageLoading inline label="Loading labels" className="py-4" />
  }

  return (
    <div className="space-y-2">
      {/* Assigned Labels */}
      <div className="flex flex-wrap gap-2">
        {customerLabels.map((assignment) => {
          const label = assignment.label
          if (!label) return null

          return (
            <LabelChip
              key={assignment.id}
              name={label.name}
              color={label.color}
              autoAssigned={assignment.auto_assigned}
              removing={removingLabel === label.id}
              onRemove={canEdit && !assignment.auto_assigned ? () => void handleRemoveLabel(label.id) : undefined}
            />
          )
        })}

        {/* The labels that can be added. The DS Dropdown is portalled, so the Card this sits
            in cannot clip the menu. */}
        {canEdit && availableLabels.length > 0 && (
          <Dropdown
            align="left"
            // auto: label names are staff-chosen, so the menu fits the longest one.
            width="auto"
            trigger={
              <Button
                type="button"
                size="sm"
                variant="secondary"
                icon={<Icon name="tag" size={12} />}
                loading={assigningLabel !== null}
              >
                Add Label
              </Button>
            }
          >
            {availableLabels.map((label) => (
              <DropdownItem
                key={label.id}
                onClick={() => void handleAssignLabel(label.id)}
                icon={
                  <span
                    aria-hidden="true"
                    className="block h-3 w-3 rounded-full"
                    style={{ backgroundColor: label.color }}
                  />
                }
              >
                {label.name}
              </DropdownItem>
            ))}
          </Dropdown>
        )}
      </div>
    </div>
  )
}
