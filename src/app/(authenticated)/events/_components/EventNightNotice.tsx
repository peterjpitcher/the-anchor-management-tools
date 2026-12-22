'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Alert } from '@/ds'
import { getEventNightNotice, type EventNightNotice as Notice } from '@/app/actions/venue-night'

interface EventNightNoticeProps {
  /** The date chosen on the form, YYYY-MM-DD. */
  date: string | null | undefined
  /** The saved event, to say whether its ticket sales are stopped. Omit for a new event. */
  eventId?: string | null
  /**
   * The notice the page read on the server for this same date. When given, it is shown without
   * reading it again; a change of date (on the event form) reads the new one.
   */
  initialResult?: EventNightNoticeResult
}

export type EventNightNoticeResult = Awaited<ReturnType<typeof getEventNightNotice>>

function describeHire(hire: Notice['hires'][number]): string {
  const rooms = hire.roomNames.length > 0 ? hire.roomNames.join(' and ') : 'No room booked yet'
  const times = hire.startTime ? `, ${hire.startTime}${hire.endTime ? ` to ${hire.endTime}` : ''}` : ''
  const guests = hire.guestCount ? `, ${hire.guestCount} ${hire.guestCount === 1 ? 'guest' : 'guests'}` : ''
  const status = hire.status === 'confirmed' ? 'confirmed' : hire.holdsRoom ? 'held' : 'enquiry'
  return `${rooms}${times}${guests} (${status})`
}

/**
 * Private hires on an event's date (review BK-071, owner decision D24), shown on the event form as
 * the date is chosen and on the event page. Events have no room of their own, so this is the only
 * place staff see that a party has the room, or the whole pub, that night. A whole-pub hire that
 * holds its room stops ticket sales for an event it overlaps.
 */
export function EventNightNotice({ date, eventId, initialResult }: EventNightNoticeProps): React.ReactElement | null {
  const [notice, setNotice] = useState<Notice | null>(initialResult?.success && initialResult.data ? initialResult.data : null)
  const [failed, setFailed] = useState(initialResult !== undefined && !(initialResult.success && initialResult.data))
  // The date the server's answer was for: only that date skips the read.
  const [initialDate] = useState(initialResult !== undefined ? date : undefined)

  useEffect(() => {
    if (initialResult !== undefined && date === initialDate) return
    let cancelled = false
    setNotice(null)
    setFailed(false)
    if (!date) return () => { cancelled = true }
    getEventNightNotice(date, eventId ?? null)
      .then((result) => {
        if (cancelled) return
        if (result.success && result.data) setNotice(result.data)
        else setFailed(true)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => { cancelled = true }
  }, [date, eventId, initialResult, initialDate])

  if (failed) {
    return (
      <Alert tone="warning" title="Private hires not checked">
        We could not check for private hires on this date. Look at the private bookings diary before going ahead.
      </Alert>
    )
  }
  if (!notice) return null

  const wholePub = notice.hires.filter((hire) => hire.wholePub)
  // BK-076, D24: an event on a day the pub or kitchen is shut is warned about, not refused. A
  // closed pub is a warning; a closed kitchen (every Monday, for one) is said, not shouted.
  const pubClosed = notice.hours?.closed === true
  const closedNotice = pubClosed
    ? 'The pub is closed on this date. Check the opening hours before putting an event on.'
    : notice.hours?.kitchenClosed
      ? 'The kitchen is closed on this date, so no food can be served at this event.'
      : null
  if (notice.hires.length === 0 && !notice.ticketSalesStopped && !closedNotice) return null

  if (notice.hires.length === 0 && !notice.ticketSalesStopped) {
    return (
      <Alert tone={pubClosed ? 'warning' : 'info'} title={pubClosed ? 'Closed on this date' : 'Kitchen closed on this date'}>
        {closedNotice}
      </Alert>
    )
  }

  return (
    <Alert tone={wholePub.length > 0 || notice.ticketSalesStopped || pubClosed ? 'warning' : 'info'} title="Private hire on this date">
      {closedNotice && <p className="mb-1 font-medium">{closedNotice}</p>}
      {notice.ticketSalesStopped && (
        <p className="mb-1 font-medium">
          Ticket sales for this event have stopped: a whole-pub private hire takes the night.
        </p>
      )}
      {notice.hires.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {notice.hires.map((hire) => (
            <li key={hire.id}>
              <Link href={`/private-bookings/${hire.id}`} className="text-primary underline">
                {describeHire(hire)}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {wholePub.length > 0 && !notice.ticketSalesStopped && (
        <p className="mt-1">
          A whole-pub hire stops ticket sales for any event it overlaps once it is confirmed or its deposit is paid.
        </p>
      )}
    </Alert>
  )
}
