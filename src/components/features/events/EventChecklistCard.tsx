'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Badge, Button, Card, CardBody, CardHeader, Checkbox, Empty, PageLoading, SubHeading, toast } from '@/ds'
import { eventChecklistStatusTextClass } from '@/app/(authenticated)/events/_shared/status-ui'
import { getTodayIsoDate, formatDateInLondon } from '@/lib/dateUtils'
import type { EventChecklistItem } from '@/lib/event-checklist'
import { getEventChecklist, toggleEventChecklistTask } from '@/app/actions/event-checklist'

interface EventChecklistCardProps {
  eventId: string
  eventName: string
  className?: string
  /**
   * The checklist the page read on the server. When given, the card shows it straight away
   * instead of reading it again after it mounts.
   */
  initialResult?: EventChecklistResult
}

export type EventChecklistResult = Awaited<ReturnType<typeof getEventChecklist>>

function initialChecklistError(result: EventChecklistResult | undefined): string | null {
  if (!result) return null
  return !result.success || !result.items ? result.error || 'Unable to load checklist' : null
}

export function EventChecklistCard({ eventId, eventName, className, initialResult }: EventChecklistCardProps) {
  const [items, setItems] = useState<EventChecklistItem[]>(
    initialResult?.success && initialResult.items ? initialResult.items : [],
  )
  const [loading, setLoading] = useState(initialResult === undefined)
  const [error, setError] = useState<string | null>(initialChecklistError(initialResult))
  // Skip the first read only for the event the server read it for.
  const [initialEventId] = useState(initialResult !== undefined ? eventId : null)
  const [switchedOff, setSwitchedOff] = useState(
    initialResult?.success === true && initialResult.enabled === false,
  )
  const pendingTasks = useRef(new Set<string>())
  const [pendingTaskKeys, setPendingTaskKeys] = useState<Set<string>>(new Set())
  const todayIso = getTodayIsoDate()

  const loadChecklist = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await getEventChecklist(eventId)
      if (!result.success || !result.items) {
        setError(result.error || 'Unable to load checklist')
        setItems([])
      } else {
        setItems(result.items)
        setSwitchedOff(result.enabled === false)
      }
    } catch (err) {
      console.error('Failed to load event checklist', err)
      setError('Unable to load checklist')
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [eventId])

  useEffect(() => {
    if (initialEventId === eventId) return
    loadChecklist()
  }, [loadChecklist, initialEventId, eventId])

  const handleToggle = useCallback(async (item: EventChecklistItem) => {
    const pendingKey = `${eventId}:${item.key}`
    if (pendingTasks.current.has(pendingKey)) return
    pendingTasks.current.add(pendingKey)
    setPendingTaskKeys(new Set(pendingTasks.current))

    const nextState = !item.completed
    const today = getTodayIsoDate()
    const updated: EventChecklistItem = {
      ...item,
      completed: nextState,
      completedAt: nextState ? new Date().toISOString() : null,
      status: nextState ? 'completed' : item.dueDate < today ? 'overdue' : item.dueDate === today ? 'due_today' : 'upcoming',
    }
    const replaceItem = (replacement: EventChecklistItem) => {
      setItems(current => current.map(existing =>
        existing.eventId === eventId && existing.key === item.key ? replacement : existing
      ))
    }
    replaceItem(updated)

    try {
      const result = await toggleEventChecklistTask(eventId, item.key, nextState)
      if (!result.success) {
        // Restore only this task so other saves in progress keep their state.
        replaceItem(item)
        toast.error(result.error || 'Failed to update task')
      } else {
        toast.success(nextState ? 'Task marked complete' : 'Task reopened')
      }
    } catch {
      replaceItem(item)
      toast.error('Failed to update task')
    } finally {
      pendingTasks.current.delete(pendingKey)
      setPendingTaskKeys(new Set(pendingTasks.current))
    }
  }, [eventId])

  const { completedCount, overdueCount, dueTodayCount, nextTask } = useMemo(() => {
    if (!items || items.length === 0) {
      return { completedCount: 0, overdueCount: 0, dueTodayCount: 0, nextTask: null as EventChecklistItem | null }
    }

    const outstanding = items
      .filter(item => !item.completed)
      .sort((a, b) => {
        if (a.dueDate === b.dueDate) {
          return a.order - b.order
        }
        return a.dueDate.localeCompare(b.dueDate)
      })

    return {
      completedCount: items.filter(item => item.completed).length,
      overdueCount: outstanding.filter(item => item.status === 'overdue').length,
      dueTodayCount: outstanding.filter(item => item.status === 'due_today').length,
      nextTask: outstanding[0] || null
    }
  }, [items])

  const outstandingItems = useMemo(() => {
    return items
      .filter(item => !item.completed)
      .sort((a, b) => {
        if (a.status !== b.status) {
          if (a.status === 'overdue') return -1
          if (b.status === 'overdue') return 1
          if (a.status === 'due_today') return -1
          if (b.status === 'due_today') return 1
        }
        if (a.dueDate === b.dueDate) {
          return a.order - b.order
        }
        return a.dueDate.localeCompare(b.dueDate)
      })
  }, [items])

  const completedItems = useMemo(() => {
    return items
      .filter(item => item.completed)
      .sort((a, b) => {
        const aDate = a.completedAt ? new Date(a.completedAt).getTime() : 0
        const bDate = b.completedAt ? new Date(b.completedAt).getTime() : 0
        return bDate - aDate
      })
  }, [items])

  const totalTasks = items.length
  const percentComplete = totalTasks > 0 ? Math.round((completedCount / totalTasks) * 100) : 0

  const getDueDescription = (item: EventChecklistItem) => {
    const dueDate = new Date(`${item.dueDate}T00:00:00`)
    const todayDate = new Date(`${todayIso}T00:00:00`)
    const diffMs = dueDate.getTime() - todayDate.getTime()
    const diffDays = Math.round(diffMs / 86400000)

    if (item.status === 'overdue') {
      const rawDays = Math.abs(diffDays)
      const daysOverdue = rawDays === 0 ? 1 : rawDays
      return `${daysOverdue} day${daysOverdue === 1 ? '' : 's'} overdue (${item.dueDateFormatted})`
    }

    if (item.status === 'due_today') {
      return 'Due today'
    }

    if (diffDays === 0) {
      return 'Due today'
    }

    return `Due in ${diffDays} day${diffDays === 1 ? '' : 's'} (${item.dueDateFormatted})`
  }

  return (
    <Card className={className}>
      <CardHeader title="Event Checklist" subtitle={`Track prep tasks for ${eventName}`} />
      <CardBody>
      {loading ? (
        <PageLoading inline label="Loading checklist" />
      ) : error ? (
        <Alert tone="danger">{error}</Alert>
      ) : switchedOff ? (
        <Empty
          size="sm"
          variant="minimal"
          centered={false}
          title="Checklist switched off"
          description="No marketing tasks or reminders for this event. Change it under Edit event, or on its category."
        />
      ) : (
        <div className="space-y-6">
          <div>
            <SubHeading>Outstanding Tasks</SubHeading>
            <div className="mt-3 space-y-3">
              {outstandingItems.length === 0 ? (
                <Empty
                  size="sm"
                  variant="minimal"
                  centered={false}
                  title="All caught up"
                  description="Every checklist item is complete for this event."
                />
              ) : (
                outstandingItems.map((item) => {
                  const isPending = pendingTaskKeys.has(`${eventId}:${item.key}`)
                  // Small text, so the map gives the dark -fg shades: base amber is too pale to read.
                  const dueColor = eventChecklistStatusTextClass(item.status)
                  return (
                    <div
                      key={item.key}
                      className="flex items-start justify-between rounded-default border border-border px-4 py-3"
                    >
                      <div className="flex flex-1 gap-3">
                        <Checkbox
                          checked={item.completed}
                          onChange={() => handleToggle(item)}
                          disabled={isPending}
                          aria-label={`Mark ${item.label} as ${item.completed ? 'incomplete' : 'complete'}`}
                          className="mt-1"
                        />
                        <div className="flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-text">{item.label}</span>
                            {!item.required && <Badge tone="neutral" size="sm">Optional</Badge>}
                            <Badge tone="neutral" size="sm">{item.channel}</Badge>
                          </div>
                          <p className={`mt-1 text-xs ${dueColor}`}>
                            {getDueDescription(item)}
                          </p>
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>

          <div>
            <SubHeading>Completed Tasks</SubHeading>
            <div className="mt-3 space-y-2">
              {completedItems.length === 0 ? (
                <Empty size="sm" variant="minimal" centered={false} title="No tasks completed yet" />
              ) : (
                completedItems.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between rounded-default bg-surface-2 px-4 py-2 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-text-muted">
                      <span>{item.label}</span>
                      {!item.required && <Badge tone="neutral" size="sm">Optional</Badge>}
                      <Badge tone="neutral" size="sm">{item.channel}</Badge>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="text-xs text-text-muted">
                        {item.completedAt
                          ? `Completed ${formatDateInLondon(item.completedAt, { day: 'numeric', month: 'short', year: 'numeric' })}`
                          : 'Completed'}
                      </div>
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => handleToggle(item)}
                        disabled={pendingTaskKeys.has(`${eventId}:${item.key}`)}
                      >
                        Reopen
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      </CardBody>
    </Card>
  )
}
