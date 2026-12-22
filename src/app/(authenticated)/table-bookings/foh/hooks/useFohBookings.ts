'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  FohScheduleResponse,
  FohUpcomingEvent,
  FohUpcomingEventsResponse,
} from '../types'

export type UseFohBookingsReturn = {
  schedule: FohScheduleResponse['data'] | null
  setSchedule: React.Dispatch<React.SetStateAction<FohScheduleResponse['data'] | null>>
  loading: boolean
  errorMessage: string | null
  setErrorMessage: React.Dispatch<React.SetStateAction<string | null>>
  reloadSchedule: (opts?: { requestedDate?: string; surfaceError?: boolean }) => Promise<void>
  /** When the schedule on screen was last read from the server, or null before the first load. */
  lastUpdatedAt: Date | null
  upcomingEvents: FohUpcomingEvent[]
  upcomingEventsLoaded: boolean
}

/** How often the "next event" line looks again: events do not change minute to minute. */
export const FOH_UPCOMING_EVENTS_REFRESH_MS = 15 * 60 * 1000

export function useFohBookings(input: {
  date: string
  /** Kept for callers; the next-event line no longer reloads on every clock tick. */
  clockNow?: Date
}): UseFohBookingsReturn {
  const { date } = input

  const [schedule, setSchedule] = useState<FohScheduleResponse['data'] | null>(null)
  const [loading, setLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  // Every successful read stamps this, whichever path asked for it. The screen says "Last updated"
  // from it and warns when it is more than about two minutes old.
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null)
  const [upcomingEvents, setUpcomingEvents] = useState<FohUpcomingEvent[]>([])
  const [upcomingEventsLoaded, setUpcomingEventsLoaded] = useState(false)

  // The day on screen and the newest schedule read, so a reply that arrives after the day has
  // changed, or after a newer read was sent, is dropped instead of drawing the wrong day.
  const dateRef = useRef(date)
  dateRef.current = date
  const latestRequestRef = useRef(0)

  const fetchSchedule = useCallback(async (requestedDate: string) => {
    const response = await fetch(`/api/foh/schedule?date=${encodeURIComponent(requestedDate)}`, {
      cache: 'no-store'
    })

    const payload = (await response.json()) as FohScheduleResponse
    if (!response.ok || !payload.success || !payload.data) {
      throw new Error(payload.error || 'Failed to load Front of House schedule')
    }

    return payload.data
  }, [])

  const fetchUpcomingEvents = useCallback(async () => {
    const response = await fetch('/api/foh/events/upcoming?limit=1', {
      cache: 'no-store'
    })

    const payload = (await response.json()) as FohUpcomingEventsResponse
    if (!response.ok || !payload.success) {
      throw new Error(payload.error || 'Failed to load upcoming events')
    }

    return Array.isArray(payload.data) ? payload.data : []
  }, [])

  // Initial schedule load and date-change load
  useEffect(() => {
    let isCancelled = false

    async function load() {
      setLoading(true)
      setErrorMessage(null)
      const requestId = ++latestRequestRef.current
      try {
        const payload = await fetchSchedule(date)

        if (!isCancelled && requestId === latestRequestRef.current) {
          setSchedule(payload)
          setLastUpdatedAt(new Date())
        }
      } catch (error) {
        if (!isCancelled) {
          setErrorMessage(error instanceof Error ? error.message : 'Failed to load Front of House schedule')
          setSchedule(null)
        }
      } finally {
        if (!isCancelled) {
          setLoading(false)
        }
      }
    }

    void load()

    return () => {
      isCancelled = true
    }
  }, [date, fetchSchedule])

  const reloadSchedule = useCallback(
    async ({ requestedDate = date, surfaceError = true }: { requestedDate?: string; surfaceError?: boolean } = {}) => {
      const requestId = ++latestRequestRef.current
      // Stale: the day changed while this read was out, or a newer read has been sent since.
      const isStale = () => requestedDate !== dateRef.current || requestId !== latestRequestRef.current
      try {
        const data = await fetchSchedule(requestedDate)
        if (isStale()) return
        setSchedule(data)
        setLastUpdatedAt(new Date())
      } catch (error) {
        if (isStale()) return
        if (surfaceError) {
          setErrorMessage(error instanceof Error ? error.message : 'Failed to reload Front of House schedule')
        }
        throw error
      }
    },
    [date, fetchSchedule]
  )

  // Upcoming events loader
  useEffect(() => {
    let cancelled = false

    const loadUpcomingEvents = async () => {
      try {
        const rows = await fetchUpcomingEvents()
        if (!cancelled) {
          setUpcomingEvents(rows.slice(0, 1))
        }
      } catch {
        if (!cancelled) {
          setUpcomingEvents([])
        }
      } finally {
        if (!cancelled) {
          setUpcomingEventsLoaded(true)
        }
      }
    }

    void loadUpcomingEvents()
    const intervalId = window.setInterval(() => { void loadUpcomingEvents() }, FOH_UPCOMING_EVENTS_REFRESH_MS)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
    }
  }, [date, fetchUpcomingEvents])

  return {
    schedule,
    setSchedule,
    loading,
    errorMessage,
    setErrorMessage,
    reloadSchedule,
    lastUpdatedAt,
    upcomingEvents,
    upcomingEventsLoaded,
  }
}
