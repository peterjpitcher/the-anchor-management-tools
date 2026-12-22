'use client'

import { useState, useMemo, useEffect } from 'react'
import dynamic from 'next/dynamic'
import {
  Card,
  CardHeader,
  Stat,
  StatGrid,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TablePagination,
  Badge,
  Button,
  Dropdown,
  DropdownItem,
  Input,
  CustomerLink,
  Empty,
  LinkButton,
  SearchInput,
} from '@/ds'
import { Icon } from '@/ds/icons'
import type { Event } from '@/types/database'
import type { EventBookingRow } from '@/app/actions/event-bookings-staff'
import { filterEventBookings } from '@/lib/events/attendee-search'
import { requiresGuestDetails } from '@/lib/events/booking-questions'
import type { EventTicketTypeRow } from '@/lib/events/ticket-types'
import { AddManualBookingForm } from './AddManualBookingForm'
import type { RefundRequestForDialog } from './RefundBookingDialog'
import { BookingContactEmailNotice } from '@/components/features/bookings/BookingContactEmailNotice'
import { usePermissions } from '@/contexts/PermissionContext'
import { formatDateInLondon } from '@/lib/dateUtils'
import { resolveEventPaymentMode } from '@/lib/events/pricing'
import {
  canEditEventBookingSeats,
  describeEventBookingPayment,
  describeEventBookingSeats,
  describeEventBookingStatus,
  canEditEventBookingGuestDetails,
  hasEventBookingGuestDetails,
  isChangeableEventBooking,
} from '@/lib/events/booking-list-display'
import { eventBookingStatusTone } from '../_shared/status-ui'
import { formatCurrency } from './event-detail-helpers'

const TextBookersDialog = dynamic(() => import('./TextBookersDialog').then((mod) => mod.TextBookersDialog), { ssr: false })

function formatBookingCreated(createdAt: string | null | undefined): string {
  if (!createdAt) return '-'
  return formatDateInLondon(createdAt, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function AttendeesTab({
  event,
  visibleBookings,
  showCancelled,
  onToggleCancelled,
  canManage,
  totalSeats,
  activeBookingsCount,
  capacityPct,
  estimatedRevenue,
  totalPaidAmount,
  totalLinkClicks,
  ticketTypes,
  basketEligible,
  onBookingCreated,
  editingBookingId,
  editSeatsValue,
  editSeatsError,
  onEditSeatsValueChange,
  onStartEditSeats,
  onSaveSeats,
  onCancelEdit,
  onCancelBooking,
  onMarkPaid,
  onRequestComp,
  onRefundBooking,
  onDecideRefund,
  onNoRefund,
  onChangeTickets,
  onEditNames,
  onRebook,
  onDeleteExpired,
  onStartTransfer,
  isPending,
}: {
  event: Event
  visibleBookings: EventBookingRow[]
  showCancelled: boolean
  onToggleCancelled: () => void
  canManage: boolean
  totalSeats: number
  activeBookingsCount: number
  capacityPct: number | null
  estimatedRevenue: number | null
  totalPaidAmount: number
  totalLinkClicks: number
  ticketTypes: EventTicketTypeRow[]
  basketEligible: boolean
  onBookingCreated: () => Promise<void> | void
  editingBookingId: string | null
  editSeatsValue: string
  editSeatsError: string | null
  onEditSeatsValueChange: (v: string) => void
  onStartEditSeats: (booking: EventBookingRow) => void
  onSaveSeats: () => void
  onCancelEdit: () => void
  onCancelBooking: (id: string) => void
  onMarkPaid: (id: string, method: 'cash' | 'card_terminal') => void
  onRequestComp: (id: string) => void
  onRefundBooking: (booking: EventBookingRow) => void
  onDecideRefund: (booking: EventBookingRow, request: RefundRequestForDialog) => void
  onNoRefund: (booking: EventBookingRow, request: RefundRequestForDialog) => void
  onChangeTickets: (booking: EventBookingRow) => void
  onEditNames: (booking: EventBookingRow) => void
  onRebook: (bookingId: string) => void
  onDeleteExpired: (bookingId: string) => void
  onStartTransfer: (id: string) => void
  isPending: boolean
}) {
  // Copying a booking's email onto the customer record edits the customer (BK-078).
  const { hasPermission } = usePermissions()
  const canUpdateCustomerEmail = hasPermission('customers', 'manage')
  // A service text to the event's bookers needs the transactional SMS permission as well (the
  // server checks both).
  const canTextBookers = canManage && hasPermission('messages', 'send_transactional')
  const [textBookersOpen, setTextBookersOpen] = useState(false)
  // The manual booking form opens from its button rather than filling the page above the list.
  const [manualBookingOpen, setManualBookingOpen] = useState(false)
  const pageSize = 25
  const [attendeePage, setAttendeePage] = useState(1)
  // Find a guest by name or by an 07 number without paging through 25 at a time (BK-180).
  const [attendeeSearch, setAttendeeSearch] = useState('')
  const matchingBookings = useMemo(
    () => filterEventBookings(visibleBookings, attendeeSearch),
    [visibleBookings, attendeeSearch],
  )
  const totalAttendeePages = Math.max(1, Math.ceil(matchingBookings.length / pageSize))
  const pagedBookings = useMemo(
    () => matchingBookings.slice((attendeePage - 1) * pageSize, attendeePage * pageSize),
    [matchingBookings, attendeePage],
  )
  useEffect(() => {
    setAttendeePage((current) => Math.min(current, totalAttendeePages))
  }, [totalAttendeePages])

  // The night's payment mode, for what the Paid column and the seat editor say (owner, 9 November 2026).
  const paymentMode = resolveEventPaymentMode(event)
  const eventTakesGuestDetails = requiresGuestDetails(event)

  // The booking's notes, where online meal and early-arrival requests land as "UNCONFIRMED
  // REQUEST" (BK-015). They were only seen if someone printed the booking sheets.
  const renderBookingNotes = (booking: EventBookingRow) => {
    const note = booking.notes?.trim()
    if (!note || booking.is_reminder_only) return null
    return (
      <div className="mt-1 flex flex-wrap items-start gap-1 text-xs text-text-muted">
        {/^UNCONFIRMED REQUEST/i.test(note) && <Badge tone="warning" size="sm">Unconfirmed request</Badge>}
        <span>{note}</span>
      </div>
    )
  }

  // The status, and how long a guest has to pay while their places are held (owner, 9 November 2026).
  const renderBookingStatus = (booking: EventBookingRow) => {
    const { label, detail } = describeEventBookingStatus(booking)
    return (
      <>
        <Badge tone={eventBookingStatusTone(booking.status)} dot>
          {label}
        </Badge>
        {detail && <div className="mt-0.5 text-xs text-text-muted">{detail}</div>}
      </>
    )
  }

  // Per-booking action cluster (mark-paid/comp/edit/edit-names/transfer/refund/
  // cancel plus the inline seats and transfer editors). Extracted so the desktop
  // table and the mobile card render the exact same controls and handlers.
  const renderBookingActions = (booking: EventBookingRow) => {
    // Guests' names and answers open from here rather than filling the list (owner, 9 November
    // 2026). Anyone who can see the page can read them, as they could in the list; only managers edit.
    const guestDetailsLabel = hasEventBookingGuestDetails(booking, eventTakesGuestDetails)
      ? canManage && eventTakesGuestDetails && !booking.attendees?.length && canEditEventBookingGuestDetails(booking)
        ? 'Add Guest Details'
        : 'Guest Details'
      : null
    const guestDetailsButton = guestDetailsLabel ? (
      <Button size="sm" variant="ghost" onClick={() => onEditNames(booking)}>
        {guestDetailsLabel}
      </Button>
    ) : null
    if (!canManage) return guestDetailsButton
    const isEditing = editingBookingId === booking.id
    const isCancelled = booking.status === 'cancelled'

    // Paid (confirmed or cancelled) bookings can be refunded after the fact:
    // cancelling with "no refund" is no longer a one-shot decision.
    const canShowRefund =
      booking.is_reminder_only !== true &&
      Number(booking.paid_amount ?? 0) > 0 &&
      (booking.status === 'confirmed' || booking.status === 'cancelled')

    if (isEditing) {
      return (
        <div>
          <div className="flex items-center gap-1">
            <Input
              inputMode="numeric"
              value={editSeatsValue}
              onChange={(e) => onEditSeatsValueChange(e.target.value.replace(/\D/g, ''))}
              min={1}
              max={20}
              className="w-16"
              aria-label="Seats"
            />
            <Button size="sm" variant="primary" onClick={onSaveSeats} disabled={isPending}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={onCancelEdit}>
              Cancel
            </Button>
          </div>
          {editSeatsError && (
            <p className="mt-1 text-xs text-danger-fg" role="alert">{editSeatsError}</p>
          )}
        </div>
      )
    }

    // Refunds waiting for a manager after staff changed the booking (owner decision D7). They stay
    // on screen until a manager refunds them or records no refund.
    const refundRequests = booking.refund_requests ?? []
    const refundRequestControls = refundRequests.length > 0 ? (
      <div className="flex w-full flex-col gap-1">
        {refundRequests.map((request) => (
          <div key={request.id} className="flex flex-wrap items-center gap-1">
            <Badge tone="warning">Refund to decide: up to {formatCurrency(request.amount)}</Badge>
            <span className="text-xs text-text-muted">{request.label}</span>
            <Button size="sm" variant="ghost" onClick={() => onDecideRefund(booking, request)}>
              Refund…
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onNoRefund(booking, request)}>
              No refund
            </Button>
          </div>
        ))}
      </div>
    ) : null

    // A cancelled booking, a payment hold that ran out (expired) and a booking after the night can
    // no longer be edited, paid or cancelled: the server refuses all three, so only what still works
    // is offered (owner, 9 November 2026). A lapsed hold can be started again with Rebook.
    if (isCancelled || !isChangeableEventBooking(booking)) {
      const canRebook = booking.status === 'expired' && booking.is_reminder_only !== true
      // An expired booking can also be deleted for good (owner, 18 November 2026); the server
      // refuses one with a payment, refund, transfer or check-in behind it.
      const canDelete = booking.status === 'expired'
      return canShowRefund || refundRequestControls || guestDetailsButton || canRebook || canDelete ? (
        <div className="flex flex-wrap items-center gap-1">
          {canRebook && (
            <Button size="sm" variant="ghost" onClick={() => onRebook(booking.id)}>
              Rebook
            </Button>
          )}
          {canDelete && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onDeleteExpired(booking.id)}
              className="text-danger-fg hover:text-danger-fg"
            >
              Delete
            </Button>
          )}
          {guestDetailsButton}
          {refundRequestControls}
          {canShowRefund && (
            <Button size="sm" variant="ghost" onClick={() => onRefundBooking(booking)}>
              Refund…
            </Button>
          )}
        </div>
      ) : null
    }

    // One action stays in view, the one most likely wanted next; the rest sit in the row's menu,
    // with Cancel Booking last and set apart, so it is never the button under a hurried thumb.
    const rowActions: Array<{ key: string; label: string; onClick: () => void; icon?: React.ReactNode }> = []
    if (booking.status === 'pending_payment') {
      rowActions.push(
        { key: 'cash', label: 'Cash Paid', onClick: () => onMarkPaid(booking.id, 'cash') },
        { key: 'card', label: 'Card Paid', onClick: () => onMarkPaid(booking.id, 'card_terminal') },
        { key: 'comp', label: 'Comp', onClick: () => onRequestComp(booking.id) },
      )
    }
    if (guestDetailsLabel) {
      rowActions.push({ key: 'guest-details', label: guestDetailsLabel, onClick: () => onEditNames(booking) })
    }
    if (canEditEventBookingSeats(booking, paymentMode)) {
      rowActions.push({ key: 'edit-seats', label: 'Edit Seats', onClick: () => onStartEditSeats(booking), icon: <Icon name="edit" size={14} /> })
    }
    if (booking.status === 'confirmed' && booking.is_reminder_only !== true) {
      rowActions.push({ key: 'change-tickets', label: 'Change Tickets', onClick: () => onChangeTickets(booking) })
    }
    if (booking.status === 'confirmed') {
      rowActions.push({ key: 'transfer', label: 'Move to Another Night…', onClick: () => onStartTransfer(booking.id) })
    }
    if (canShowRefund) {
      rowActions.push({ key: 'refund', label: 'Refund…', onClick: () => onRefundBooking(booking) })
    }
    const [primaryAction, ...menuActions] = rowActions

    return (
      <div className="flex flex-wrap items-center gap-1">
        {primaryAction && (
          <Button size="sm" variant="secondary" onClick={primaryAction.onClick} icon={primaryAction.icon}>
            {primaryAction.label}
          </Button>
        )}
        <Dropdown
          width="auto"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              icon={<Icon name="moreHorizontal" size={16} />}
              aria-label="More booking actions"
            />
          }
        >
          {menuActions.map((action) => (
            <DropdownItem key={action.key} onClick={action.onClick} icon={action.icon}>
              {action.label}
            </DropdownItem>
          ))}
          {menuActions.length > 0 && <div role="separator" className="my-1 border-t border-border" />}
          <DropdownItem danger onClick={() => onCancelBooking(booking.id)} icon={<Icon name="x" size={14} />}>
            Cancel Booking
          </DropdownItem>
        </Dropdown>
        {refundRequestControls}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Guests who gave a different email for their booking than the one on their record (BK-078). */}
      {visibleBookings.filter((booking) => booking.contact_email).map((booking) => (
        <BookingContactEmailNotice
          key={`contact-email-${booking.id}`}
          bookingType="event"
          bookingId={booking.id}
          guestName={[booking.customer?.first_name, booking.customer?.last_name].filter(Boolean).join(' ') || null}
          contactEmail={booking.contact_email as string}
          customerEmail={booking.customer?.email ?? null}
          canUpdateCustomer={canUpdateCustomerEmail}
        />
      ))}
      <StatGrid columns={3}>
        <Stat label="Total Seats Booked" value={totalSeats} />
        <Stat label="Active Bookings" value={activeBookingsCount} />
        <Stat label="Capacity" value={capacityPct !== null ? `${capacityPct}%` : '-'} />
        {/* A flat £25 a booked seat for bar and food, not ticket money (BK-118). */}
        <Stat
          label="Est. bar and food spend"
          value={estimatedRevenue !== null ? formatCurrency(estimatedRevenue) : '-'}
          hint="£25 a head, not ticket money"
        />
        <Stat label="Paid" value={formatCurrency(totalPaidAmount)} />
        <Stat label="Link Clicks" value={totalLinkClicks.toLocaleString()} />
      </StatGrid>

      {/* Manual booking form, opened from Add Booking */}
      {canManage && manualBookingOpen && (
        <div className="space-y-2">
          <AddManualBookingForm
            event={event}
            ticketTypes={ticketTypes}
            basketEligible={basketEligible}
            onCreated={onBookingCreated}
          />
          <div className="flex justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={() => setManualBookingOpen(false)}>
              Close Booking Form
            </Button>
          </div>
        </div>
      )}

      {canTextBookers && textBookersOpen && (
        <TextBookersDialog
          open={textBookersOpen}
          eventId={event.id}
          eventName={event.name}
          onClose={() => setTextBookersOpen(false)}
        />
      )}

      {/* Bookings table */}
      <Card>
        <CardHeader
          title="Attendees"
          action={
            // CardHeader wraps these under the title on a narrow card.
            <>
              {canManage && !manualBookingOpen && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Icon name="plus" size={14} />}
                  onClick={() => setManualBookingOpen(true)}
                >
                  Add Booking
                </Button>
              )}
              {canManage && (
                // Check-in is the door kiosk, outside the staff shell, so it opens in its own tab
                // and this page stays where it was.
                <LinkButton
                  href={`/events/${event.id}/check-in`}
                  target="_blank"
                  variant="secondary"
                  size="sm"
                  icon={<Icon name="externalLink" size={14} />}
                >
                  Open Check-In Kiosk
                </LinkButton>
              )}
              {canTextBookers && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Icon name="message" size={14} />}
                  onClick={() => setTextBookersOpen(true)}
                  disabled={activeBookingsCount === 0}
                >
                  Text Bookers
                </Button>
              )}
              <LinkButton
                href={`/api/events/${event.id}/booking-sheets`}
                download
                variant="secondary"
                size="sm"
                icon={<Icon name="download" size={14} />}
                disabled={activeBookingsCount === 0}
              >
                Booking Sheets
              </LinkButton>
              <LinkButton
                href={`/api/events/${event.id}/guest-list`}
                download
                variant="secondary"
                size="sm"
                icon={<Icon name="download" size={14} />}
                disabled={activeBookingsCount === 0}
              >
                Guest List
              </LinkButton>
              <Button variant="ghost" size="sm" onClick={onToggleCancelled}>
                {showCancelled ? 'Hide Cancelled and Expired' : 'Show Cancelled and Expired'}
              </Button>
            </>
          }
        />
        {visibleBookings.length === 0 ? (
          <Empty size="sm" title="No bookings yet" description="Bookings for this event show here once they are made." />
        ) : (
          <>
            <div className="mb-3 max-w-sm">
              <SearchInput
                aria-label="Search attendees by name or phone"
                value={attendeeSearch}
                onChange={(value) => {
                  setAttendeeSearch(value)
                  setAttendeePage(1)
                }}
                placeholder="Search by name or phone (07...)"
              />
            </div>
            {matchingBookings.length === 0 ? (
              <Empty size="sm" title="No attendees match" description="Check the spelling, or search by phone number." />
            ) : null}
            {/* Desktop table */}
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Booking</TableHead>
                    <TableHead>Seats</TableHead>
                    <TableHead>Phone</TableHead>
                    <TableHead>Paid</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pagedBookings.map((booking) => {
                    const isEditing = editingBookingId === booking.id
                    const customerName = [
                      booking.customer?.first_name,
                      booking.customer?.last_name,
                    ]
                      .filter(Boolean)
                      .join(' ') || '-'
                    const isCancelled = booking.status === 'cancelled'

                    return (
                      <TableRow key={booking.id} className={isCancelled ? 'opacity-50' : ''}>
                        <TableCell>
                          <CustomerLink
                            customerId={booking.customer?.id ?? null}
                            name={customerName}
                            fallback="-"
                          />
                          {renderBookingNotes(booking)}
                        </TableCell>
                        <TableCell>
                          {isEditing ? (
                            renderBookingActions(booking)
                          ) : (
                            <>
                              {describeEventBookingSeats(booking)}
                              {booking.ticket_breakdown && (
                                <div className="mt-0.5 text-xs text-text-muted">{booking.ticket_breakdown}</div>
                              )}
                            </>
                          )}
                        </TableCell>
                        <TableCell>{booking.customer?.mobile_number ?? '-'}</TableCell>
                        <TableCell>{describeEventBookingPayment(booking, paymentMode)}</TableCell>
                        <TableCell>{renderBookingStatus(booking)}</TableCell>
                        <TableCell>{formatBookingCreated(booking.created_at)}</TableCell>
                        <TableCell>
                          {isEditing ? null : renderBookingActions(booking)}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>

            {/* Mobile card list */}
            <div className="block md:hidden divide-y divide-border px-pad-card">
              {pagedBookings.map((booking) => {
                const customerName = [
                  booking.customer?.first_name,
                  booking.customer?.last_name,
                ]
                  .filter(Boolean)
                  .join(' ') || '-'
                const isCancelled = booking.status === 'cancelled'
                const actions = renderBookingActions(booking)

                return (
                  <div key={booking.id} className={`py-4 ${isCancelled ? 'opacity-50' : ''}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 font-medium">
                        <CustomerLink
                          customerId={booking.customer?.id ?? null}
                          name={customerName}
                          fallback="-"
                        />
                      </div>
                      <div className="text-right">{renderBookingStatus(booking)}</div>
                    </div>

                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                      <div>
                        <dt className="text-xs font-medium text-text-muted">Seats</dt>
                        <dd className="mt-0.5 text-text">
                          {describeEventBookingSeats(booking)}
                          {booking.ticket_breakdown && (
                            <div className="mt-0.5 text-xs text-text-muted">{booking.ticket_breakdown}</div>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium text-text-muted">Phone</dt>
                        <dd className="mt-0.5 text-text">{booking.customer?.mobile_number ?? '-'}</dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium text-text-muted">Paid</dt>
                        <dd className="mt-0.5 text-text">{describeEventBookingPayment(booking, paymentMode)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs font-medium text-text-muted">Created</dt>
                        <dd className="mt-0.5 text-text">{formatBookingCreated(booking.created_at)}</dd>
                      </div>
                    </dl>

                    {renderBookingNotes(booking)}

                    {actions && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {actions}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            <TablePagination
              page={attendeePage}
              totalPages={totalAttendeePages}
              onPageChange={setAttendeePage}
              pageSize={pageSize}
              totalItems={visibleBookings.length}
            />
          </>
        )}
      </Card>
    </div>
  )
}
