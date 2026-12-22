'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Button, SearchInput } from '@/ds'
import { cn } from '@/lib/utils'
import { formatDateInLondon } from '@/lib/dateUtils'
import { referenceCandidates } from '@/lib/table-bookings/reference-lookup'
import type { FohBookingLookupResult, FohScheduleResponse } from '../types'
import {
  formatFohClock,
  getBookingVisualLabel,
  searchFohBookings,
  type FohSearchResult,
} from '../utils'

/** A query the any-date lookup can answer: a phone number, or something shaped like a reference. */
export function canLookUpOtherDates(query: string): boolean {
  const trimmed = query.trim()
  const digits = trimmed.replace(/\D/g, '')
  if (/^[+\d\s().-]+$/.test(trimmed) && digits.length >= 7) return true
  // A reference has digits in it; a plain name ("Smith") is not sent.
  return /\d/.test(trimmed) && referenceCandidates(trimmed).length > 0
}

/**
 * Find a booking by the guest's name, phone number or the booking reference, for the day shown
 * (owner decision, 22 November 2026). A guest gives a name at the bar; scanning twenty lanes for it
 * is the slow part. Tapping a result opens that booking's panel. A reference or a phone number can
 * also be looked up on every date, for a guest who has the day wrong.
 */
export const FohBookingSearch = React.memo(function FohBookingSearch({
  schedule,
  onOpen,
  onOpenOtherDate,
  className,
}: {
  schedule: FohScheduleResponse['data'] | null
  onOpen: (result: FohSearchResult) => void
  /** Opens a booking found on another date: the screen moves to that day and opens it. */
  onOpenOtherDate?: (result: FohBookingLookupResult) => void
  className?: string
}) {
  const [query, setQuery] = useState('')
  const results = useMemo(() => searchFohBookings(schedule, query), [schedule, query])
  const searching = query.trim().length > 0
  const offerOtherDates = Boolean(onOpenOtherDate) && canLookUpOtherDates(query)
  const [otherDates, setOtherDates] = useState<
    { query: string; state: 'loading' } | { query: string; state: 'done'; results: FohBookingLookupResult[] } | { query: string; state: 'failed'; message: string } | null
  >(null)
  // The query as typed now, for an any-date answer that arrives after it changed.
  const queryRef = useRef(query)
  queryRef.current = query
  const lookupAbortRef = useRef<AbortController | null>(null)
  // A different query forgets the last any-date answer and drops a lookup still in flight.
  useEffect(() => {
    setOtherDates((current) => (current && current.query !== query ? null : current))
    if (lookupAbortRef.current) {
      lookupAbortRef.current.abort()
      lookupAbortRef.current = null
    }
  }, [query])
  useEffect(() => () => lookupAbortRef.current?.abort(), [])
  // Never show an answer for a query other than the one in the box.
  const currentOtherDates = otherDates && otherDates.query === query ? otherDates : null

  async function lookUpOtherDates() {
    const asked = query
    lookupAbortRef.current?.abort()
    const controller = new AbortController()
    lookupAbortRef.current = controller
    // Only an answer to the query still in the box may be stored.
    const settle = (next: NonNullable<typeof otherDates>) => {
      if (controller.signal.aborted || queryRef.current !== asked) return
      setOtherDates(next)
    }
    setOtherDates({ query: asked, state: 'loading' })
    try {
      const response = await fetch(`/api/foh/booking-lookup?q=${encodeURIComponent(asked.trim())}`, { cache: 'no-store', signal: controller.signal })
      const payload = await response.json().catch(() => null) as { data?: FohBookingLookupResult[]; error?: string } | null
      if (!response.ok || !Array.isArray(payload?.data)) {
        settle({ query: asked, state: 'failed', message: payload?.error || 'Could not search other dates. Try again.' })
        return
      }
      settle({ query: asked, state: 'done', results: payload.data })
    } catch {
      settle({ query: asked, state: 'failed', message: 'Could not search other dates. Try again.' })
    } finally {
      if (lookupAbortRef.current === controller) lookupAbortRef.current = null
    }
  }

  function clear() {
    lookupAbortRef.current?.abort()
    lookupAbortRef.current = null
    setQuery('')
    setOtherDates(null)
  }

  return (
    <div className={cn('relative', className)}>
      <div className="flex items-center gap-2">
        <SearchInput
          id="foh-booking-search"
          aria-label="Find a booking by name, phone or reference"
          value={query}
          onChange={setQuery}
          placeholder="Find a booking by name, phone or reference"
          className="min-h-touch w-full"
        />
        {searching && (
          <Button type="button" variant="secondary" onClick={clear} className="min-h-touch shrink-0">
            Clear
          </Button>
        )}
      </div>

      {searching && (
        <div
          role="region"
          aria-label="Bookings found"
          className="absolute inset-x-0 top-full z-30 mt-1 max-h-80 overflow-y-auto rounded-lg border border-border-strong bg-surface shadow-lg"
        >
          {results.length === 0 ? (
            <p className="px-3 py-3 text-sm text-text-muted">No booking with that name, phone or reference on this day.</p>
          ) : (
            <ul>
              {results.map((result) => {
                const { booking } = result
                return (
                  <li key={booking.id} className="border-b border-border last:border-b-0">
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        onOpen(result)
                        clear()
                      }}
                      className="h-auto min-h-touch w-full flex-wrap justify-between gap-x-3 gap-y-0.5 rounded-none px-3 py-2 text-left font-normal focus-visible:shadow-ring-inset"
                    >
                      <span className="text-sm font-semibold text-text">
                        {booking.guest_name || booking.booking_reference || 'Booking'}
                      </span>
                      <span className="text-sm text-text-muted">
                        {formatFohClock(booking.booking_time)} · {booking.party_size || 1} people · {getBookingVisualLabel(booking)}
                        {result.laneTableName ? ` · ${result.laneTableName}` : ''}
                        {booking.booking_reference ? ` · ${booking.booking_reference}` : ''}
                      </span>
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
          {offerOtherDates && (
            <div className="border-t border-border px-3 py-2">
              {currentOtherDates?.state === 'done' ? (
                currentOtherDates.results.length === 0 ? (
                  <p className="text-sm text-text-muted">No booking found on any date.</p>
                ) : (
                  <>
                    <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">Any date</p>
                    <ul aria-label="Bookings on any date">
                      {currentOtherDates.results.map((found) => (
                        <li key={found.id}>
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() => {
                              onOpenOtherDate?.(found)
                              clear()
                            }}
                            className="h-auto min-h-touch w-full flex-wrap justify-between gap-x-3 gap-y-0.5 px-0 py-2 text-left font-normal"
                          >
                            <span className="text-sm font-semibold text-text">
                              {found.guest_name || found.booking_reference || 'Booking'}
                            </span>
                            <span className="text-sm text-text-muted">
                              {formatDateInLondon(found.booking_date, { weekday: 'short', day: 'numeric', month: 'short' })}
                              {found.booking_time ? ` · ${formatFohClock(found.booking_time)}` : ''}
                              {` · ${found.party_size || 1} people`}
                              {found.booking_reference ? ` · ${found.booking_reference}` : ''}
                            </span>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </>
                )
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={currentOtherDates?.state === 'loading'}
                  onClick={() => void lookUpOtherDates()}
                  className="min-h-touch w-full"
                >
                  Search all dates
                </Button>
              )}
              {currentOtherDates?.state === 'failed' && (
                <p className="mt-1 text-sm text-danger-fg" role="alert">{currentOtherDates.message}</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
})
