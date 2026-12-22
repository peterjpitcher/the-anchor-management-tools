'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { Alert, Badge, Card, CardBody, CardHeader, DataTable, LinkButton, SearchInput, Select } from '@/ds'
import { getTableBookingStatusBadgeClasses } from '@/lib/table-bookings/ui'
import { privateBookingStatusTone } from '@/app/(authenticated)/private-bookings/_shared/status-ui'
import { formatCurrency } from '../_lib/format'
import type { BookingSource, UnifiedBookingRow } from '../_lib/types'

type TimeFilter = 'all' | 'upcoming' | 'past'

interface BookingHistoryCardProps {
  rows: UnifiedBookingRow[]
  loadErrors: string[]
  /** Shown when some types were cut to their most recent bookings: what is missing. */
  partialNote: string | null
  /** "Show All Bookings" or "Show Recent Bookings", whichever is not showing now. */
  toggleLink: { href: string; label: string } | null
}

const BOOKING_COLUMNS = [
  {
    key: 'bookingDisplay',
    header: 'When',
    sortable: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => a.bookingTimestamp - b.bookingTimestamp,
    cell: (booking: UnifiedBookingRow) => (
      <div className="space-y-1">
        <p className="text-sm font-medium text-text">{booking.bookingDisplay}</p>
        <p className="text-xs text-text-muted">{booking.reference ? `Ref ${booking.reference}` : 'No reference'}</p>
      </div>
    ),
  },
  {
    key: 'sourceLabel',
    header: 'Type',
    sortable: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => a.sourceLabel.localeCompare(b.sourceLabel),
    cell: (booking: UnifiedBookingRow) => <Badge size="sm">{booking.sourceLabel}</Badge>,
  },
  {
    key: 'title',
    header: 'Booking',
    sortable: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => a.title.localeCompare(b.title),
    cell: (booking: UnifiedBookingRow) => (
      <div className="space-y-1">
        {booking.href ? (
          // Opens the booking itself (BK-181); the event row opens its event page.
          <Link href={booking.href} className="text-sm font-medium text-primary hover:underline">
            {booking.title}
          </Link>
        ) : (
          <p className="text-sm font-medium text-text">{booking.title}</p>
        )}
        <p className="text-xs text-text-muted">{booking.summary}</p>
      </div>
    ),
  },
  {
    key: 'status',
    header: 'Status',
    sortable: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => a.status.localeCompare(b.status),
    cell: (booking: UnifiedBookingRow) => {
      // Status colours come from the booking status maps, so a status reads the same here as on
      // the screens that own it: private bookings use the private booking map, everything else
      // the table booking map (owner decision D4). Each row carries its stored status key, so the
      // colour never depends on the label (an event booking labelled "Booked" is 'confirmed').
      if (booking.source === 'private') {
        return (
          <Badge size="sm" tone={privateBookingStatusTone(booking.statusKey)}>
            {booking.status}
          </Badge>
        )
      }
      // The table booking map returns Badge-matching class strings (it includes category tones
      // Badge has no prop for), so they are applied over Badge's neutral colours.
      return (
        <Badge size="sm" className={getTableBookingStatusBadgeClasses(booking.statusKey)}>
          {booking.status}
        </Badge>
      )
    },
  },
  {
    key: 'interest',
    header: 'Interest',
    sortable: true,
    hideOnMobile: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => a.interest.localeCompare(b.interest),
    cell: (booking: UnifiedBookingRow) => <span className="text-sm text-text">{booking.interest}</span>,
  },
  {
    key: 'partySize',
    header: 'Party',
    sortable: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => (a.partySize ?? 0) - (b.partySize ?? 0),
    cell: (booking: UnifiedBookingRow) => <span className="text-sm text-text">{booking.partySize ?? '-'}</span>,
  },
  {
    key: 'amount',
    header: 'Value',
    sortable: true,
    hideOnMobile: true,
    sortFn: (a: UnifiedBookingRow, b: UnifiedBookingRow) => (a.amount ?? 0) - (b.amount ?? 0),
    cell: (booking: UnifiedBookingRow) => (
      <span className="text-sm text-text">{booking.amount != null ? formatCurrency(booking.amount) : '-'}</span>
    ),
  },
]

export function BookingHistoryCard({
  rows,
  loadErrors,
  partialNote,
  toggleLink,
}: BookingHistoryCardProps): React.JSX.Element {
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState<BookingSource | 'all'>('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [interestFilter, setInterestFilter] = useState('all')
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('all')

  const statusOptions = useMemo(
    () => Array.from(new Set(rows.map((booking) => booking.status))).sort((a, b) => a.localeCompare(b)),
    [rows]
  )
  const interestOptions = useMemo(
    () => Array.from(new Set(rows.map((booking) => booking.interest))).sort((a, b) => a.localeCompare(b)),
    [rows]
  )

  const filtered = useMemo(() => {
    const now = Date.now()
    const searchValue = search.trim().toLowerCase()
    return rows.filter((booking) => {
      if (typeFilter !== 'all' && booking.source !== typeFilter) return false
      if (statusFilter !== 'all' && booking.status !== statusFilter) return false
      if (interestFilter !== 'all' && booking.interest !== interestFilter) return false
      if (timeFilter === 'upcoming' && (!booking.bookingTimestamp || booking.bookingTimestamp < now)) return false
      if (timeFilter === 'past' && (!booking.bookingTimestamp || booking.bookingTimestamp >= now)) return false
      if (!searchValue) return true
      return [booking.title, booking.reference, booking.status, booking.interest, booking.summary]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(searchValue)
    })
  }, [interestFilter, rows, search, statusFilter, timeFilter, typeFilter])

  return (
    <Card>
      <CardHeader
        title="All Bookings"
        subtitle="Filter and sort every booking tied to this customer to understand what they attend most"
        action={
          <Badge size="sm">
            {filtered.length} of {rows.length}
          </Badge>
        }
      />
      {loadErrors.length > 0 ? (
        // A failed query used to drop that booking type silently (BK-092).
        <CardBody className="border-b border-border">
          <Alert tone="danger" title="Some bookings could not be loaded">
            These are missing from the list and the figures above: {loadErrors.join(', ')}. Reload the page
            to try again before relying on this customer&apos;s history.
          </Alert>
        </CardBody>
      ) : null}
      {partialNote || toggleLink ? (
        <CardBody className="flex flex-wrap items-center justify-between gap-3 border-b border-border">
          <p className="text-sm text-text-muted">{partialNote ?? 'Showing every booking for this customer.'}</p>
          {toggleLink ? (
            <LinkButton href={toggleLink.href} size="sm" variant="secondary">
              {toggleLink.label}
            </LinkButton>
          ) : null}
        </CardBody>
      ) : null}
      {/* Filters sit directly above the table they filter. */}
      <CardBody className="border-b border-border">
        <div className="flex flex-wrap items-end gap-3">
          <SearchInput
            value={search}
            onSearch={setSearch}
            placeholder="Search booking type, status, reference…"
            aria-label="Search bookings"
            debounceDelay={150}
            className="w-full sm:w-72"
          />
          <Select
            aria-label="Booking type"
            value={typeFilter}
            onChange={(event) => setTypeFilter(event.target.value as BookingSource | 'all')}
            options={[
              { value: 'all', label: 'All booking types' },
              { value: 'event', label: 'Event bookings' },
              { value: 'table', label: 'Table bookings' },
              { value: 'private', label: 'Private bookings' },
              { value: 'parking', label: 'Parking bookings' },
            ]}
          />
          <Select
            aria-label="When"
            value={timeFilter}
            onChange={(event) => setTimeFilter(event.target.value as TimeFilter)}
            options={[
              { value: 'all', label: 'All time' },
              { value: 'upcoming', label: 'Upcoming only' },
              { value: 'past', label: 'Past only' },
            ]}
          />
          <Select aria-label="Status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="all">All statuses</option>
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Interest"
            value={interestFilter}
            onChange={(event) => setInterestFilter(event.target.value)}
          >
            <option value="all">All interests</option>
            {interestOptions.map((interest) => (
              <option key={interest} value={interest}>
                {interest}
              </option>
            ))}
          </Select>
        </div>
      </CardBody>
      <DataTable
        data={filtered}
        columns={BOOKING_COLUMNS}
        getRowKey={(booking) => booking.key}
        bordered={false}
        className="max-shell:p-4"
        emptyMessage={
          rows.length === 0
            ? loadErrors.length > 0
              ? 'Bookings could not be loaded'
              : 'No bookings yet'
            : 'No bookings match these filters'
        }
        emptyDescription={
          rows.length === 0
            ? loadErrors.length > 0
              ? 'Reload the page to try again.'
              : 'This customer has not made a booking yet.'
            : 'Clear one or more filters to see more bookings.'
        }
      />
    </Card>
  )
}
