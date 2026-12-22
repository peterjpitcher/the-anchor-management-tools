'use client'

import { useEffect, useState } from 'react'
import { updateOnboardingChecklist, getOnboardingProgress } from '@/app/actions/employeeActions'
import { Alert, Card, CardBody, CardHeader, Checkbox, Empty, PageLoading, ProgressBar, Spinner, toast } from '@/ds'
import { formatDateInLondon } from '@/lib/dateUtils'
import { isSigningOwnedChecklistField } from '@/lib/employees/checklist-rules'

interface OnboardingChecklistTabProps {
  employeeId: string
  canEdit: boolean
  /**
   * When the starter was told, during onboarding, that they cannot be given shifts until their
   * right to work check is done. A record that we told them, never evidence of a check.
   */
  rightToWorkNoticeAt?: string | null
  /** Why the onboarding answers could not be loaded, if they could not. */
  answersLoadError?: string | null
}

interface ChecklistItem {
  field: string
  label: string
  completed: boolean
  date?: string | null
}

type ChecklistProgress = {
  completed: number
  total: number
  percentage: number
  items: ChecklistItem[]
}

/** The checklist with one item changed, and its totals worked out again. */
export function applyChecklistChange(
  progress: ChecklistProgress,
  field: string,
  saved: { completed: boolean; date: string | null },
): ChecklistProgress {
  const items = progress.items.map((item) =>
    item.field === field ? { ...item, completed: saved.completed, date: saved.date } : item,
  )
  const completed = items.filter((item) => item.completed).length
  const total = items.length
  return { completed, total, percentage: total === 0 ? 0 : Math.round((completed / total) * 100), items }
}

export default function OnboardingChecklistTab({
  employeeId,
  canEdit,
  rightToWorkNoticeAt,
  answersLoadError,
}: OnboardingChecklistTabProps) {
  const [loading, setLoading] = useState(true)
  const [updating, setUpdating] = useState<string | null>(null)
  const [progress, setProgress] = useState<ChecklistProgress | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    loadProgress()
  }, [employeeId])

  async function loadProgress() {
    setLoading(true)
    setError(null)

    try {
      const result = await getOnboardingProgress(employeeId)
      if (result.error) {
        setError(result.error)
      }
      setProgress(result.data ?? null)
    } catch {
      setError('Failed to load onboarding checklist.')
      setProgress(null)
    } finally {
      setLoading(false)
    }
  }

  async function handleToggle(field: string, currentValue: boolean) {
    if (!canEdit || isSigningOwnedChecklistField(field)) {
      return
    }

    setUpdating(field)

    // A thrown action (a network drop, say) used to leave the spinner turning for good.
    try {
      const result = await updateOnboardingChecklist(employeeId, field, !currentValue)

      if (result.success) {
        // Update the one row from the saved result rather than reloading the whole checklist.
        const saved = result.data ?? { completed: !currentValue, date: null }
        setProgress((current) => (current ? applyChecklistChange(current, field, saved) : current))
      } else {
        // Show error
        toast.error(result.error || 'Failed to update checklist')
      }
    } catch {
      toast.error('Failed to update checklist')
    } finally {
      setUpdating(null)
    }
  }

  // What the starter was told about the right to work check, and when. Shown with the checklist
  // because it is part of onboarding; it is not the check itself.
  const rightToWorkNotice = answersLoadError ? (
    <Alert tone="danger" size="sm">{answersLoadError}</Alert>
  ) : rightToWorkNoticeAt ? (
    <Alert tone="info" size="sm" title="Told about the right to work check">
      On {formatDateInLondon(rightToWorkNoticeAt)} they confirmed during onboarding that they understand they cannot be given shifts until their right to work check is done. This is not the check itself.
    </Alert>
  ) : null

  if (loading) {
    return (
      <Card>
        <CardHeader title="Onboarding Checklist" />
        <PageLoading inline label="Loading onboarding checklist" />
      </Card>
    )
  }

  if (error) {
    return (
      <Card>
        <CardHeader title="Onboarding Checklist" />
        <CardBody>
          <Alert tone="danger" size="sm">{error}</Alert>
        </CardBody>
      </Card>
    )
  }

  if (!progress || !progress.items || progress.items.length === 0) {
    return (
      <div className="space-y-6">
        <Card>
          <CardHeader title="Onboarding Checklist" />
          <Empty
            size="sm"
            title="No onboarding tasks yet"
            description="The checklist appears here once it is set up."
          />
        </Card>
        {rightToWorkNotice}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Onboarding Progress" />
        <CardBody className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-text">Overall Progress</span>
            <span className="text-sm font-medium text-text">{progress.percentage}%</span>
          </div>
          <ProgressBar value={progress.percentage} tone="success" size="md" label="Onboarding progress" />
          <p className="text-sm text-text-muted">
            {progress.completed} of {progress.total} tasks completed
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Onboarding Tasks"
          subtitle="Check off each task as it's completed; the date is recorded automatically"
        />
        <ul className="divide-y divide-border">
          {progress.items.map((item) => {
            const date = item.date
            const isUpdating = updating === item.field
            const setBySigning = isSigningOwnedChecklistField(item.field)

            return (
              <li key={item.field} className="flex items-start gap-2 px-pad-card py-4">
                <div className="min-w-0 flex-1 space-y-1">
                  <Checkbox
                    id={item.field}
                    checked={item.completed}
                    onChange={() => handleToggle(item.field, item.completed)}
                    disabled={isUpdating || !canEdit || setBySigning}
                    label={item.label}
                    description={item.completed && date ? `Completed on ${formatDateInLondon(date)}` : undefined}
                    className="flex-1"
                  />
                  {setBySigning && (
                    <p className="text-xs text-text-muted">
                      Ticked automatically when the worker agreement is signed. Send it from the Signing tab.
                    </p>
                  )}
                </div>
                {isUpdating && <Spinner size="sm" />}
              </li>
            )
          })}
        </ul>
      </Card>

      {rightToWorkNotice}

      <Alert tone="info" title="Important Notes">
        <ul className="list-disc space-y-1 pl-5">
          <li>WhatsApp groups are for shift coordination and team communication</li>
          <li>Till system access requires manager approval</li>
          <li>Flow training must be completed within probation period</li>
          <li>Employment agreement must be signed before first shift</li>
        </ul>
      </Alert>

      {progress.completed === progress.total && (
        <Alert tone="success" role="status" title="Onboarding Complete!">
          All onboarding tasks have been completed. This employee is ready to start work.
        </Alert>
      )}
    </div>
  )
}
