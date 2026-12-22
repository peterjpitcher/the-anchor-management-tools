'use client'

import {
  Card,
  CardHeader,
  CardBody,
  Table,
  Badge,
  DescriptionList,
} from '@/ds'
import type { DescriptionListItem } from '@/ds'
import type { Event } from '@/types/database'
import { formatDateInLondon, formatTime12Hour, formatDateTime12Hour } from '@/lib/dateUtils'
import { resolveEventOnlineDiscountAmount, resolveEventPaymentMode, resolveEventPriceAmount, resolveEventTicketPriceAmount } from '@/lib/events/pricing'
import { formatCurrency, CopyButton } from './event-detail-helpers'

function formatBookingMode(mode: Event['booking_mode']): string {
  switch (mode) {
    case 'general':
      return 'Tickets (no assigned seats)'
    case 'mixed':
      return 'Mixed'
    case 'communal':
      return 'Communal seating'
    case 'table':
      return 'Table booking'
    default:
      return 'Table booking'
  }
}

function formatPaymentMode(paymentMode: Event['payment_mode']): string | null {
  switch (paymentMode) {
    case 'prepaid':
      return 'paid online'
    case 'cash_only':
      return 'cash on arrival'
    case 'free':
      return 'free'
    default:
      return null
  }
}

function formatEventCost(event: Event): string {
  const ticketPrice = resolveEventTicketPriceAmount(event)
  const onlinePrice = resolveEventPriceAmount(event)
  const onlineSaving = resolveEventOnlineDiscountAmount(event)
  const paymentModeValue = resolveEventPaymentMode(event) as Event['payment_mode']
  const paymentMode = formatPaymentMode(paymentModeValue)

  if (ticketPrice === 0 && paymentModeValue === 'free') {
    return 'Free'
  }

  if (onlineSaving > 0 && onlinePrice !== ticketPrice) {
    return `Ticket ${formatCurrency(ticketPrice)} per person, online ${formatCurrency(onlinePrice)} (save ${formatCurrency(onlineSaving)})${paymentMode ? `, ${paymentMode}` : ''}`
  }

  return `${formatCurrency(ticketPrice)} per person${paymentMode ? `, ${paymentMode}` : ''}`
}

export function OverviewTab({ event, statusBadges }: { event: Event; statusBadges: React.ReactNode }) {
  // One row per fact, in the order the page has always shown them; rows that do not apply to
  // this event are left out.
  const items: DescriptionListItem[] = [
    { key: 'date', label: 'Date', value: formatDateInLondon(event.date, { day: 'numeric', month: 'long', year: 'numeric' }) },
    { key: 'time', label: 'Time', value: formatTime12Hour(event.time) },
  ]
  if (event.end_time) items.push({ key: 'end-time', label: 'End Time', value: formatTime12Hour(event.end_time) })
  if (event.doors_time) items.push({ key: 'doors', label: 'Doors', value: formatTime12Hour(event.doors_time) })
  if (event.last_entry_time) items.push({ key: 'last-entry', label: 'Last Entry', value: formatTime12Hour(event.last_entry_time) })
  if (event.booking_cutoff_at) {
    items.push({
      key: 'sales-close',
      label: 'Online Sales Close',
      value: (
        <ValueWithExtra value={formatDateTime12Hour(event.booking_cutoff_at)}>
          {new Date(event.booking_cutoff_at).getTime() < Date.now() && (
            <Badge tone="neutral" size="sm">Online sales closed</Badge>
          )}
        </ValueWithExtra>
      ),
    })
  }
  if (event.capacity_unavailable) {
    items.push({ key: 'availability', label: 'Availability', value: 'Currently unavailable' })
  } else if (event.booking_mode === 'communal') {
    items.push(
      { key: 'seated-remaining', label: 'Seated Places Remaining', value: String(event.seated_remaining ?? 'Unavailable') },
      { key: 'standing-remaining', label: 'Standing Tickets Remaining', value: String(event.standing_remaining ?? 'Unavailable') },
      { key: 'standing-limit', label: 'Standing Ticket Limit', value: String(event.resolved_standing_capacity ?? 0) },
    )
    if (event.seated_capacity != null) {
      items.push({ key: 'seating-limit', label: 'Existing Seating Limit', value: String(event.seated_capacity) })
    }
  } else if (event.booking_mode === 'general') {
    items.push({ key: 'ticket-limit', label: 'Ticket Limit', value: String(event.capacity ?? 'Unlimited') })
  } else {
    items.push({
      key: 'seated-remaining',
      label: 'Seated Places Remaining',
      value: (
        <>
          {String(event.seated_remaining ?? 'Unavailable')}
          <span className="block text-sm text-text-muted">Subject to a suitable table for the party size.</span>
        </>
      ),
    })
  }
  items.push(
    { key: 'booking-type', label: 'Booking Type', value: formatBookingMode(event.booking_mode) },
    { key: 'cost', label: 'Cost', value: formatEventCost(event) },
  )
  if (event.performer_name) {
    items.push({
      key: 'performer',
      label: 'Performer',
      value: `${event.performer_name}${event.performer_type ? ` (${event.performer_type})` : ''}`,
    })
  }
  if (event.slug) {
    items.push({
      key: 'slug',
      label: 'Slug',
      value: (
        <ValueWithExtra value={event.slug}>
          <CopyButton text={event.slug} label="Slug" />
        </ValueWithExtra>
      ),
    })
  }
  if (event.brief) {
    items.push({ key: 'brief', label: 'Brief', value: <CopyButton text={event.brief} label="Brief" />, span: 2 })
  }
  if (event.booking_url) {
    items.push({
      key: 'booking-url',
      label: 'Booking URL',
      value: (
        <ValueWithExtra value={event.booking_url}>
          <CopyButton text={event.booking_url} label="Booking URL" />
        </ValueWithExtra>
      ),
      span: 2,
    })
  }

  return (
    <Card>
      <CardHeader title="Event Details" action={<div className="flex flex-wrap items-center gap-2">{statusBadges}</div>} />
      <CardBody>
        <div className="flex flex-col gap-6 lg:flex-row">
          {event.hero_image_url && (
            <div className="shrink-0">
              <img
                src={event.hero_image_url}
                alt={`${event.name} hero image`}
                className="rounded-lg w-full lg:w-64 lg:h-64 aspect-square object-cover"
              />
            </div>
          )}
          <DescriptionList items={items} className="flex-1 content-start" />
        </div>
      </CardBody>
    </Card>
  )
}

/** A value with something beside it: a copy button or a small badge. */
function ValueWithExtra({ value, children }: { value: string; children?: React.ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 break-words">{value}</span>
      {children}
    </span>
  )
}
