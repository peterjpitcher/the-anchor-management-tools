'use client'

import { useEffect, useRef } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { shiftIsoDate, toLocalIsoDate } from '@/lib/dateUtils'

type AssignmentRecord = {
  table_booking_id?: string | null
  start_datetime?: string | null
  end_datetime?: string | null
}

/**
 * Whether a change to booking_table_assignments can touch the schedule for `date`.
 * booking_table_assignments has no date column to filter the subscription on, so every table move
 * on every day arrives here; only these refetch:
 *
 *  - a booking already on screen (moved off, shortened, unassigned);
 *  - an assignment whose time falls on the service date, or before 6am the next morning (an
 *    after-midnight close);
 *  - a change that carries neither (a delete with only its id), which cannot be ruled out.
 */
export function assignmentChangeTouchesDate(
  payload: { new?: AssignmentRecord | Record<string, never> | null; old?: AssignmentRecord | Record<string, never> | null },
  date: string,
  knownBookingIds: ReadonlySet<string>
): boolean {
  const nextDay = shiftIsoDate(date, 1)
  const records = [payload.new, payload.old].filter(
    (record): record is AssignmentRecord => Boolean(record && Object.keys(record).length > 0)
  )
  if (records.length === 0) return true

  let sawAnything = false
  for (const record of records) {
    if (record.table_booking_id) {
      sawAnything = true
      if (knownBookingIds.has(record.table_booking_id)) return true
    }
    for (const instant of [record.start_datetime, record.end_datetime]) {
      if (!instant) continue
      const parsed = new Date(instant)
      if (!Number.isFinite(parsed.getTime())) continue
      sawAnything = true
      const londonDate = toLocalIsoDate(parsed)
      if (londonDate === date) return true
      if (londonDate === nextDay) {
        const londonHour = Number(
          new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(parsed)
        )
        if (londonHour < 6) return true
      }
    }
  }
  return !sawAnything
}

/**
 * The ONE mechanism that keeps the FOH schedule up to date (owner decision, 22 November 2026):
 *
 *  1. a Supabase realtime subscription on the floor-plan tables, so a change made on another
 *     device appears within about half a second;
 *  2. a 60 second refetch as the safety net, for the tables that are not watched live and for a
 *     realtime connection that has quietly dropped;
 *  3. a refetch the moment the tab becomes visible again or the network returns, which is when an
 *     iPad that slept or lost wifi is most out of date.
 *
 * All three go through one debounced refresh, so they can never stack. There is no other timer
 * that refetches the schedule. Refreshes are held back while a drag is in flight, and one runs as
 * soon as the drag ends.
 */
export function useFohRealtime(input: {
  supabase: SupabaseClient
  date: string
  isDragging: boolean
  reloadSchedule: (opts?: { requestedDate?: string; surfaceError?: boolean }) => Promise<void>
  /** The bookings on screen, so a table assignment change for another day is ignored. */
  knownBookingIds?: ReadonlySet<string>
}): void {
  const { supabase, date, isDragging, reloadSchedule } = input

  const knownBookingIdsRef = useRef<ReadonlySet<string>>(input.knownBookingIds ?? new Set())
  knownBookingIdsRef.current = input.knownBookingIds ?? new Set()

  // Keep a ref in sync with isDragging so the realtime subscription callback
  // can check drag state without stale closure issues.
  const isDraggingRef = useRef(false)
  useEffect(() => {
    isDraggingRef.current = isDragging
  }, [isDragging])

  // Stable ref to reloadSchedule so the effect closure doesn't go stale.
  const reloadScheduleRef = useRef(reloadSchedule)
  useEffect(() => {
    reloadScheduleRef.current = reloadSchedule
  }, [reloadSchedule])

  // When drag ends, trigger a schedule refresh to pick up any server changes.
  const prevIsDraggingRef = useRef(false)
  useEffect(() => {
    if (prevIsDraggingRef.current && !isDragging) {
      void reloadScheduleRef.current?.({ requestedDate: date, surfaceError: false }).catch(() => {})
    }
    prevIsDraggingRef.current = isDragging
  }, [isDragging, date])

  useEffect(() => {
    let cancelled = false
    let refreshTimeoutId: number | null = null
    let pollIntervalId: number | null = null
    let channel: RealtimeChannel | null = null

    const queueRefresh = () => {
      if (cancelled) return
      // Suppress realtime refresh while a drag is in flight to avoid disrupting the drag ghost
      if (isDraggingRef.current) return
      if (refreshTimeoutId != null) {
        window.clearTimeout(refreshTimeoutId)
      }

      refreshTimeoutId = window.setTimeout(() => {
        refreshTimeoutId = null
        void reloadScheduleRef.current?.({ requestedDate: date, surfaceError: false }).catch(() => {
          // Best-effort realtime refresh; date-based loader handles surfaced errors.
        })
      }, 500)
    }

    // Only the floor-plan tables are watched live. customers, private_bookings and
    // private_booking_items were dropped (spec D1, owner approval 18 November 2026): customers is
    // written by every booking, message and marketing send, and the Realtime WAL polling for these
    // tables cost more database time than anything else. A renamed customer or a new private hire
    // now appears on the 60-second poll below instead of instantly. The tables were also taken out
    // of the supabase_realtime publication (migration 20261118120300), so do not add them back here
    // without re-adding them there.
    channel = supabase
      .channel(`foh-schedule-live-${date}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'table_bookings', filter: `booking_date=eq.${date}` },
        queueRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'booking_table_assignments' },
        (payload: { new?: AssignmentRecord | null; old?: AssignmentRecord | null }) => {
          if (assignmentChangeTouchesDate(payload, date, knownBookingIdsRef.current)) queueRefresh()
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'tables' },
        queueRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'venue_space_table_areas' },
        queueRefresh
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'table_areas' },
        queueRefresh
      )
      .subscribe()

    pollIntervalId = window.setInterval(queueRefresh, 60_000)

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') queueRefresh()
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    window.addEventListener('online', queueRefresh)

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      window.removeEventListener('online', queueRefresh)
      if (refreshTimeoutId != null) {
        window.clearTimeout(refreshTimeoutId)
      }
      if (pollIntervalId != null) {
        window.clearInterval(pollIntervalId)
      }
      if (channel) {
        supabase.removeChannel(channel)
      }
    }
  }, [date, supabase])
}
