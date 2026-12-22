'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Empty,
  PageLoading,
  SubHeading,
} from '@/ds'
import { Icon } from '@/ds/icons'
import {
  describeSeriesSchedule,
  type EventSeriesStatus,
  type SeriesSpecialHoursDay,
} from '@/lib/events/series'
import {
  listEventSeries,
  setEventSeriesPaused,
  unskipEventSeriesDate,
  type EventSeriesListItem,
} from '@/app/actions/event-series'
import type { EventCategory } from '@/types/event-categories'
import { formatSeriesDate, showResult } from './series-panel-helpers'
import { SeriesDrawer } from './SeriesDrawer'
import { SkipDateModal } from './SkipDateModal'
import { EndRunModal } from './EndRunModal'

const STATUS_BADGE: Record<EventSeriesStatus, { tone: 'success' | 'warning' | 'neutral'; label: string }> = {
  active: { tone: 'success', label: 'Running' },
  paused: { tone: 'warning', label: 'Paused' },
  ended: { tone: 'neutral', label: 'Ended' },
}

export interface MakeFullEventRequest {
  series: EventSeriesListItem
  date: string
}

interface RepeatingEventsPanelProps {
  categories: EventCategory[]
  canManage: boolean
  onMakeFullEvent: (request: MakeFullEventRequest) => void
  /** Bumped by the parent after a full event is made, so the list reloads. */
  refreshKey?: number
  /** The repeating event to open on: its dates start expanded. Set when its night is clicked on the calendar. */
  focusSeriesId?: string | null
  /** Called after every saved change (create, edit, skip, undo, pause, end), so the calendar reloads its nights. */
  onSeriesChanged?: () => void
  /**
   * Bumped by the page's New Event menu ("Repeating event") to open the new repeating event form.
   * 0 opens nothing.
   */
  createRequestKey?: number
}

export function RepeatingEventsPanel({ categories, canManage, onMakeFullEvent, refreshKey = 0, focusSeriesId = null, onSeriesChanged, createRequestKey = 0 }: RepeatingEventsPanelProps) {
  const [series, setSeries] = useState<EventSeriesListItem[] | null>(null)
  const [closedDays, setClosedDays] = useState<SeriesSpecialHoursDay[]>([])
  const [today, setToday] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editing, setEditing] = useState<EventSeriesListItem | 'new' | null>(null)
  const [skipping, setSkipping] = useState<EventSeriesListItem | null>(null)
  const [ending, setEnding] = useState<EventSeriesListItem | null>(null)
  const [pausing, setPausing] = useState<EventSeriesListItem | null>(null)
  const [expanded, setExpanded] = useState<string | null>(focusSeriesId)

  useEffect(() => {
    if (createRequestKey > 0 && canManage) setEditing('new')
  }, [createRequestKey, canManage])

  const load = useCallback(async () => {
    try {
      const result = await listEventSeries()
      if (result.error || !result.data) {
        setLoadError(result.error ?? 'Repeating events could not be loaded')
        return
      }
      setLoadError(null)
      setSeries(result.data.series)
      setClosedDays(result.data.closedDays)
      setToday(result.data.today)
    } catch {
      setLoadError('Repeating events could not be loaded. Refresh the page to try again.')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  async function reloadAfterChange() {
    onSeriesChanged?.()
    await load()
  }

  async function undoSkip(item: EventSeriesListItem, date: string) {
    const result = await unskipEventSeriesDate({ seriesId: item.id, date })
    if (showResult(result, `${formatSeriesDate(date)} is back on`)) await reloadAfterChange()
  }

  if (loadError) {
    return (
      <Alert
        tone="danger"
        title="Repeating events could not be loaded"
        actions={<Button type="button" variant="secondary" size="sm" onClick={() => void load()}>Try Again</Button>}
      >
        {loadError}
      </Alert>
    )
  }
  if (!series) return <PageLoading inline label="Loading repeating events" />

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-text-muted">
          A night that runs every week. It has no bookings, tickets, texts or checklist. Make one date a full event when it needs them.
        </p>
        {canManage && (
          <Button type="button" variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => setEditing('new')}>
            New repeating event
          </Button>
        )}
      </div>

      {series.length === 0 ? (
        <Empty title="No repeating events yet" description="Set up a night that runs on the same day every week." />
      ) : (
        <ul className="space-y-3">
          {series.map((item) => {
            const badge = STATUS_BADGE[item.status]
            const isOpen = expanded === item.id
            const dates = [
              ...item.upcoming.map((o) => ({ date: o.date, skip: null as null | (typeof item.upcomingSkipped)[number] })),
              ...item.upcomingSkipped.map((s) => ({ date: s.date, skip: s })),
            ]
              .sort((a, b) => a.date.localeCompare(b.date))
              .slice(0, 12)
            return (
              <li key={item.id}>
                <Card>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <SubHeading as="h3">{item.name}</SubHeading>
                        <Badge tone={badge.tone} size="sm">{badge.label}</Badge>
                      </div>
                      <p className="text-sm text-text">{describeSeriesSchedule(item)}</p>
                      <p className="text-sm text-text-muted">
                        {item.status === 'active'
                          ? item.nextOccurrence
                            ? `Next: ${formatSeriesDate(item.nextOccurrence.date)}`
                            : 'No dates ahead'
                          : item.status === 'paused'
                            ? 'Hidden from the website and calendar until resumed'
                            : `Ended${item.endsOn ? ` after ${formatSeriesDate(item.endsOn)}` : ''}`}
                        {item.status !== 'ended' && item.endsOn ? `. Last date ${formatSeriesDate(item.endsOn)}` : ''}
                      </p>
                    </div>
                    {canManage && (
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="secondary" size="sm" onClick={() => setEditing(item)}>Edit</Button>
                        {item.status === 'active' && (
                          <Button type="button" variant="secondary" size="sm" onClick={() => setSkipping(item)}>Skip a date</Button>
                        )}
                        {item.status !== 'ended' && (
                          <Button type="button" variant="secondary" size="sm" onClick={() => setPausing(item)}>
                            {item.status === 'paused' ? 'Resume' : 'Pause'}
                          </Button>
                        )}
                        <Button type="button" variant="secondary" size="sm" onClick={() => setEnding(item)}>
                          {item.status === 'ended' ? 'Restart' : 'End the run'}
                        </Button>
                      </div>
                    )}
                  </div>

                  {item.status !== 'ended' && dates.length > 0 && (
                    <div className="mt-3">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-expanded={isOpen}
                        onClick={() => setExpanded(isOpen ? null : item.id)}
                      >
                        {isOpen ? 'Hide dates' : 'Show the next 12 dates'}
                      </Button>
                      {isOpen && (
                        <ul className="mt-2 divide-y divide-border rounded-default border border-border">
                          {dates.map(({ date, skip }) => (
                            <li key={date} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                              <span className={skip ? 'text-text-muted line-through' : 'text-text'}>
                                {formatSeriesDate(date)}
                              </span>
                              <span className="flex flex-wrap items-center gap-2">
                                {skip?.kind === 'manual' && (
                                  <span className="text-xs text-text-muted">Skipped{skip.reason ? `: ${skip.reason}` : ''}</span>
                                )}
                                {skip?.kind === 'closed' && <span className="text-xs text-text-muted">Pub closed (special hours)</span>}
                                {skip?.kind === 'replaced' && <span className="text-xs text-text-muted">A full event this week</span>}
                                {canManage && skip?.kind === 'manual' && (
                                  <Button type="button" variant="ghost" size="sm" onClick={() => void undoSkip(item, date)}>Undo</Button>
                                )}
                                {canManage && !skip && item.status === 'active' && (
                                  <Button type="button" variant="ghost" size="sm" onClick={() => onMakeFullEvent({ series: item, date })}>
                                    Make this date a full event
                                  </Button>
                                )}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </Card>
              </li>
            )
          })}
        </ul>
      )}

      <SeriesDrawer
        open={editing !== null}
        series={editing === 'new' ? null : editing}
        categories={categories}
        closedDays={closedDays}
        today={today}
        onClose={() => setEditing(null)}
        onSaved={async () => {
          setEditing(null)
          await reloadAfterChange()
        }}
        onImagesChanged={load}
      />

      <SkipDateModal
        series={skipping}
        onClose={() => setSkipping(null)}
        onSaved={async () => {
          setSkipping(null)
          await reloadAfterChange()
        }}
      />

      <EndRunModal
        series={ending}
        onClose={() => setEnding(null)}
        onSaved={async () => {
          setEnding(null)
          await reloadAfterChange()
        }}
      />

      <ConfirmDialog
        open={pausing !== null}
        onClose={() => setPausing(null)}
        title={pausing?.status === 'paused' ? `Resume ${pausing?.name}?` : `Pause ${pausing?.name ?? ''}?`}
        message={
          pausing?.status === 'paused'
            ? 'It will show on the website and the Pub Ops calendar again.'
            : 'It will be hidden from the website and the Pub Ops calendar until you resume it. Nothing is deleted.'
        }
        confirmLabel={pausing?.status === 'paused' ? 'Resume' : 'Pause'}
        onConfirm={async () => {
          if (!pausing) return
          const result = await setEventSeriesPaused({ seriesId: pausing.id, paused: pausing.status !== 'paused' })
          if (showResult(result, pausing.status === 'paused' ? 'Resumed' : 'Paused')) {
            setPausing(null)
            await reloadAfterChange()
          }
        }}
      />
    </div>
  )
}
