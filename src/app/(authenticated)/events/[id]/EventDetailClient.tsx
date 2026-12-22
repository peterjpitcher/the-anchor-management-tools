'use client'

import { useState, useCallback, useTransition, useMemo, useEffect } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  Alert,
  Card,
  Checkbox,
  PageLayout,
  PageLoading,
  Tabs,
  Badge,
  Button,
  Input,
  Select,
  ConfirmDialog,
  Textarea,
  toast,
} from '@/ds'
import { Icon } from '@/ds/icons'
import type { Event } from '@/types/database'
import type { EventBookingRow } from '@/app/actions/event-bookings-staff'
import type { EventMarketingLink } from '@/app/actions/event-marketing-links'
import type { EventMarketingMessage } from '@/app/actions/event-marketing-messages'
import type { EventCategory } from '@/types/event-categories'
import { getEventById, deleteEvent } from '@/app/actions/events'
import {
  getEventBookings,
  updateEventManualBookingSeats,
  cancelEventManualBooking,
} from '@/app/actions/event-bookings-staff'
import {
  decideNoEventRefund,
  getEventBookingRefundInfo,
  markEventBookingPaidManually,
  getEventBookingDoorCharge,
} from '@/app/actions/event-booking-payments'
import { generateEventMarketingLinks } from '@/app/actions/event-marketing-links'
import { EventTicketTypesCard } from './EventTicketTypesCard'
import { EventChangesAfterBookingCard, type EventChangesAfterBookingResult } from './EventChangesAfterBookingCard'
import { EventGuestsNotReachedCard, type EventGuestsNotReachedResult } from './EventGuestsNotReachedCard'
import { EventTicketSettings, type TicketSettingsEvent } from './EventTicketSettings'
import { EventGuestAnswersCard } from './EventGuestAnswersCard'
import { EventUnbookedRepliesCard, type UnbookedEventRepliesResult } from './EventUnbookedRepliesCard'
import { isOnDoorList } from '@/lib/events/door-list'
import { requiresGuestDetails } from '@/lib/events/booking-questions'
import { ticketsMissingDetails } from '@/lib/events/guest-details-edit'
import type { EventTicketTypeRow } from '@/lib/events/ticket-types'
import type { TransferRequest } from './TransferBookingDialog'
import type { RefundRequestForDialog } from './RefundBookingDialog'
import { PaidNeedsActionCard, type PaymentExceptionsResult } from './PaidNeedsActionCard'
import { EventOutcomesCard, type EventDoorTakingsResult } from './EventOutcomesCard'
import { EventNightNotice, type EventNightNoticeResult } from '../_components/EventNightNotice'
import { EventLifecycleActions } from '../_components/EventLifecycleActions'
import { KitchenLoadEditor, type KitchenLoadSummary } from '@/components/kitchen/KitchenLoadEditor'
import { setEventKitchenLoad } from '@/app/actions/kitchen-load'
import { deleteExpiredEventBooking } from '@/app/actions/event-booking-delete'
import { describeSeatUpdateBlock, validateSeatsInput } from './manual-booking-helpers'
import { EventChecklistCard, type EventChecklistResult } from '@/components/features/events/EventChecklistCard'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { resolveEventPaymentMode, resolveEventTicketPriceAmount } from '@/lib/events/pricing'
import { buildEventBookingStats } from '@/lib/events/stats'
import { canEditEventBookingGuestDetails } from '@/lib/events/booking-list-display'
import { eventStatusLabel, eventStatusTone } from '../_shared/status-ui'
import { formatCurrency, formatStatusLabel } from './event-detail-helpers'
import { OverviewTab } from './OverviewTab'
import { ShortLinksTab } from './ShortLinksTab'
import { AttendeesTab } from './AttendeesTab'
import { MarketingMessagesCard, MarketingTab } from './MarketingTab'

/* ------------------------------------------------------------------ */
/*  Lazily loaded parts                                                */
/* ------------------------------------------------------------------ */

// The edit drawer and the booking dialogs are only needed once someone opens them, so their code
// is loaded then rather than with the page. Each is mounted only while open.
const EventDrawer = dynamic(
  () => import('@/app/(authenticated)/events/_components/EventDrawer').then((mod) => mod.EventDrawer),
  { ssr: false },
)
const RefundBookingDialog = dynamic(() => import('./RefundBookingDialog').then((mod) => mod.RefundBookingDialog), { ssr: false })
const TransferBookingDialog = dynamic(() => import('./TransferBookingDialog').then((mod) => mod.TransferBookingDialog), { ssr: false })
const ChangeTicketsDialog = dynamic(() => import('./ChangeTicketsDialog').then((mod) => mod.ChangeTicketsDialog), { ssr: false })
const GuestDetailsModal = dynamic(() => import('./AddGuestDetailsModal').then((mod) => mod.GuestDetailsModal), { ssr: false })
const RebookBookingDialog = dynamic(() => import('./RebookBookingDialog').then((mod) => mod.RebookBookingDialog), { ssr: false })

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

/**
 * What the page read on the server for the cards that used to read it themselves after the page
 * loaded. Each card still reloads its own data after a change.
 */
export interface EventDetailInitialCards {
  guestsNotReached: EventGuestsNotReachedResult
  changesAfterBooking: EventChangesAfterBookingResult
  unbookedReplies: UnbookedEventRepliesResult
  paymentExceptions: PaymentExceptionsResult
  checklist: EventChecklistResult
  nightNotice: EventNightNoticeResult
  /** Only on a pay-on-arrival night that has started, where the door money panel shows. */
  doorTakings?: EventDoorTakingsResult
}

interface EventDetailClientProps {
  event: Event | null
  bookings: EventBookingRow[]
  marketingLinks: EventMarketingLink[]
  /** Null when the viewer lacks messages.view: the sent-messages card is then hidden. */
  marketingMessages: EventMarketingMessage[] | null
  categories: EventCategory[]
  permissions: { canEdit: boolean; canDelete: boolean; canManage: boolean }
  ticketTypesEnabled: boolean
  initialTicketTypes: EventTicketTypeRow[]
  /** The covers the kitchen counts for this event (D29, BK-072). */
  kitchen?: KitchenLoadSummary | null
  kitchenError?: boolean
  initialError: string | null
  initialCards?: EventDetailInitialCards
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export default function EventDetailClient({
  event: initialEvent,
  bookings: initialBookings,
  marketingLinks: initialLinks,
  marketingMessages,
  categories,
  permissions,
  ticketTypesEnabled,
  initialTicketTypes,
  kitchen,
  kitchenError,
  initialError,
  initialCards,
}: EventDetailClientProps) {
  const router = useRouter()
  const [event, setEvent] = useState<Event | null>(initialEvent)
  useEffect(() => setEvent(initialEvent), [initialEvent])
  const searchParams = useSearchParams()
  const [activeTab, setActiveTab] = useState(searchParams.get('tab') === 'tickets' ? 'ticket-types' : 'overview')
  // The overview cards unmount when another tab opens. The server snapshot is only for their first
  // showing; once staff have left Overview, a return re-reads so nothing new is hidden.
  const [overviewSnapshotUsed, setOverviewSnapshotUsed] = useState(false)
  useEffect(() => {
    if (activeTab !== 'overview') setOverviewSnapshotUsed(true)
  }, [activeTab])
  const overviewCards = overviewSnapshotUsed ? undefined : initialCards
  useEffect(() => { if (searchParams.get('tab') === 'tickets') setActiveTab('ticket-types') }, [searchParams])
  // Ticket types apply to standard (table/general) events only; communal/mixed
  // events stay single-price. Gated by the server-resolved feature flag.
  const showTicketTypesTab = !!event && (ticketTypesEnabled || resolveEventPaymentMode(event) !== 'free')
  const allowMultipleTicketTypes =
    ticketTypesEnabled &&
    event?.booking_mode !== 'communal' &&
    event?.booking_mode !== 'mixed'
  const [bookings, setBookings] = useState<EventBookingRow[]>(initialBookings)
  // Kept here so a ticket saved on the Tickets tab reaches the manual booking form at once.
  const [ticketTypes, setTicketTypes] = useState<EventTicketTypeRow[]>(initialTicketTypes)
  useEffect(() => setTicketTypes(initialTicketTypes), [initialTicketTypes])
  const [links, setLinks] = useState<EventMarketingLink[]>(initialLinks)
  const [showCancelled, setShowCancelled] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)

  // Edit seats state
  const [editingBookingId, setEditingBookingId] = useState<string | null>(null)
  const [editSeatsValue, setEditSeatsValue] = useState('')
  const [editSeatsError, setEditSeatsError] = useState<string | null>(null)

  // Row action dialogs
  const [refundingBooking, setRefundingBooking] = useState<EventBookingRow | null>(null)
  // A waiting refund request a manager is deciding (owner decision D7).
  const [refundingRequest, setRefundingRequest] = useState<RefundRequestForDialog | null>(null)
  const [noRefundTarget, setNoRefundTarget] = useState<{ booking: EventBookingRow; request: RefundRequestForDialog } | null>(null)
  const [noRefundNote, setNoRefundNote] = useState('')
  const [changeTicketsBooking, setChangeTicketsBooking] = useState<EventBookingRow | null>(null)
  const [addDetailsBooking, setAddDetailsBooking] = useState<EventBookingRow | null>(null)
  // A lapsed booking being started again (owner, 9 November 2026).
  const [rebookBookingId, setRebookBookingId] = useState<string | null>(null)
  // A lapsed booking being removed from the list for good (owner, 18 November 2026).
  const [deletingBookingId, setDeletingBookingId] = useState<string | null>(null)
  const [compBookingId, setCompBookingId] = useState<string | null>(null)
  const [compReason, setCompReason] = useState('')
  const [doorPayment, setDoorPayment] = useState<{
    bookingId: string
    method: 'cash' | 'card_terminal'
    amount: number | null
    seats: number | null
    /** The online price staff may give instead (owner, 10 November 2026); null when none. */
    onlineAmount: number | null
    giveOnlinePrice: boolean
    error: string | null
  } | null>(null)

  // Cancel confirmation state
  const [cancellingBookingId, setCancellingBookingId] = useState<string | null>(null)
  const [cancelRefundInfo, setCancelRefundInfo] = useState<{
    canRefund: boolean
    maxRefundable: number
    policySuggestion: number
    amountPaid: number
  } | null>(null)
  const [cancelRefundLoading, setCancelRefundLoading] = useState(false)
  const [cancelRefundOn, setCancelRefundOn] = useState(false)
  const [cancelRefundMode, setCancelRefundMode] = useState<'full' | 'partial'>('full')
  const [cancelRefundAmount, setCancelRefundAmount] = useState('')
  // The booking being moved to another night: the dialog picks the night, then asks the new
  // night's questions (BK-028).
  const [transferRequest, setTransferRequest] = useState<TransferRequest | null>(null)

  /* ---- Derived data ---- */

  // The door list rule the booking sheets and guest list use too (BK-030): cancelled bookings
  // and lapsed payment holds are not coming.
  const activeBookings = useMemo(() => bookings.filter(isOnDoorList), [bookings])
  // BK-016: on an event that needs every guest's details, how many tickets still lack a name or a
  // required answer (phone, bar and kiosk bookings, and bookings made before a question was added).
  const ticketsNeedingDetails = useMemo(
    () => (event && requiresGuestDetails(event) ? ticketsMissingDetails(activeBookings, event.booking_questions ?? []) : 0),
    [event, activeBookings],
  )

  const visibleBookings = useMemo(
    () => (showCancelled ? bookings : activeBookings),
    [showCancelled, bookings, activeBookings],
  )

  const eventStats = useMemo(
    () => event ? buildEventBookingStats(event, bookings, links) : null,
    [event, bookings, links],
  )

  const totalSeats = eventStats?.totalSeats ?? 0
  const capacityPct = eventStats?.capacityPct ?? null
  const estimatedRevenue = eventStats?.estimatedRevenue ?? 0
  const totalPaidAmount = useMemo(
    () => activeBookings.reduce((sum, booking) => sum + Math.max(0, Number(booking.paid_amount || 0)), 0),
    [activeBookings],
  )
  const totalLinkClicks = eventStats?.totalLinkClicks ?? 0

  const canDeleteEvent = permissions.canDelete || permissions.canManage
  // On the night itself (London date) the attendee list and check-in are what staff need, so the
  // overview opens with them.
  const isEventDay = !!event && event.date === getTodayIsoDate()
  const resolvedEventPrice = event ? resolveEventTicketPriceAmount(event) : 0
  const resolvedPaymentMode = event ? resolveEventPaymentMode(event) : 'free'

  /* ---- Refresh bookings ---- */

  const refreshBookings = useCallback(async () => {
    if (!event) return
    const result = await getEventBookings(event.id)
    if (result.data) {
      setBookings(result.data)
    }
  }, [event])

  // Reloads just the event, after a change saved on this page (the ticket settings, say), instead
  // of re-reading every section with a full page refresh.
  const refreshEvent = useCallback(async () => {
    if (!event) return
    try {
      const result = await getEventById(event.id)
      if (result.data) {
        setEvent(result.data)
      }
    } catch {
      // The change itself was saved; the page shows the old values until it is reloaded.
    }
  }, [event])

  /* ---- Edit drawer ---- */

  const handleDrawerSave = useCallback(async () => {
    setDrawerOpen(false)
    if (!event) return
    await refreshEvent()
    await refreshBookings()
  }, [event, refreshEvent, refreshBookings])

  /* ---- Edit seats ---- */

  const handleStartEditSeats = useCallback((booking: EventBookingRow) => {
    setEditingBookingId(booking.id)
    setEditSeatsValue(String(booking.seats ?? 1))
    setEditSeatsError(null)
  }, [])

  const handleEditSeatsValueChange = useCallback((value: string) => {
    setEditSeatsValue(value)
    setEditSeatsError(null)
  }, [])

  const handleSaveSeats = useCallback(() => {
    if (!editingBookingId || !event) return
    // Out-of-range input gets an inline error rather than being silently clamped.
    const seatsCheck = validateSeatsInput(editSeatsValue)
    if (seatsCheck.error || seatsCheck.seats === null) {
      setEditSeatsError(seatsCheck.error ?? 'Enter the number of seats.')
      return
    }
    const seatsToSave = seatsCheck.seats
    startTransition(async () => {
      const result = await updateEventManualBookingSeats({
        bookingId: editingBookingId,
        seats: seatsToSave,
      })
      if ('error' in result) {
        toast.error(result.error)
      } else if (result.data.state === 'blocked') {
        // A refusal comes back as success with state 'blocked'; nothing was saved.
        toast.error(describeSeatUpdateBlock(result.data.reason))
      } else {
        toast.success('Seats updated')
        setEditingBookingId(null)
        setEditSeatsError(null)
        await refreshBookings()
      }
    })
  }, [editingBookingId, editSeatsValue, event, refreshBookings])

  /* ---- Cancel booking ---- */

  // Load refund context (max refundable, policy suggestion, permission) when the
  // cancel dialog opens, and reset the refund choice when it closes.
  useEffect(() => {
    if (!cancellingBookingId) {
      setCancelRefundInfo(null)
      setCancelRefundLoading(false)
      setCancelRefundOn(false)
      setCancelRefundMode('full')
      setCancelRefundAmount('')
      return
    }
    let cancelled = false
    setCancelRefundLoading(true)
    setCancelRefundInfo(null)
    getEventBookingRefundInfo(cancellingBookingId)
      .then((res) => {
        if (cancelled || 'error' in res) return
        setCancelRefundInfo(res.data)
        if (res.data.maxRefundable > 0 && res.data.canRefund) {
          setCancelRefundOn(true)
          setCancelRefundMode('full')
          setCancelRefundAmount(res.data.maxRefundable.toFixed(2))
        }
      })
      .catch(() => {
        // Refund info is optional here; without it the refund option simply stays off.
      })
      .finally(() => {
        if (!cancelled) setCancelRefundLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [cancellingBookingId])

  const handleConfirmCancel = useCallback(() => {
    if (!cancellingBookingId || !event) return
    const refundDecision: 'none' | 'full' | 'partial' =
      cancelRefundInfo && cancelRefundInfo.canRefund && cancelRefundInfo.maxRefundable > 0 && cancelRefundOn
        ? cancelRefundMode
        : 'none'
    startTransition(async () => {
      const result = await cancelEventManualBooking({
        bookingId: cancellingBookingId,
        refundDecision,
        ...(refundDecision === 'partial' ? { refundAmount: Number(cancelRefundAmount) || 0 } : {}),
      })
      if ('error' in result) {
        toast.error(result.error)
      } else {
        const refundAmount = result.data.refund_amount || 0
        if (result.data.warning) {
          // A follow-up write failed after the cancellation (or the refund) went through.
          toast.warning(result.data.warning, { duration: 12000 })
        } else if (result.data.refund_status === 'succeeded' && refundAmount > 0) {
          toast.success(`Booking cancelled. Refund issued: ${formatCurrency(refundAmount)}`)
        } else if (result.data.refund_status === 'pending' && refundAmount > 0) {
          toast.success(`Booking cancelled. Refund pending: ${formatCurrency(refundAmount)}`)
        } else if ((result.data.refund_status === 'manual_required' || result.data.refund_status === 'failed') && refundAmount > 0) {
          toast.warning(`Booking cancelled. Refund needs staff follow-up: ${formatCurrency(refundAmount)}`)
        } else {
          toast.success('Booking cancelled')
        }
        setCancellingBookingId(null)
        await refreshBookings()
      }
    })
  }, [cancellingBookingId, event, refreshBookings, cancelRefundInfo, cancelRefundOn, cancelRefundMode, cancelRefundAmount])

  const handleConfirmDelete = useCallback(() => {
    if (!deletingBookingId) return
    startTransition(async () => {
      const result = await deleteExpiredEventBooking({ bookingId: deletingBookingId })
      if ('error' in result) {
        toast.error(result.error)
        return
      }
      toast.success('Booking deleted')
      setDeletingBookingId(null)
      await refreshBookings()
    })
  }, [deletingBookingId, refreshBookings])

  // Cash Paid and Card Paid show the amount before anything is recorded, and a comp needs a
  // reason (BK-217). Errors throw so the dialog stays open and shows them.
  const handleMarkPaid = useCallback(async (
    bookingId: string,
    method: 'cash' | 'card_terminal' | 'comp',
    details: { confirmedAmount?: number; note?: string; price?: 'door' | 'online' },
  ): Promise<void> => {
    const result = await markEventBookingPaidManually({ bookingId, method, ...details })
    if ('error' in result) {
      throw new Error(result.error)
    }
    if (result.data.state === 'manual_review') {
      toast.warning('Payment recorded. Booking needs staff review.')
    } else if (result.data.state === 'blocked') {
      throw new Error(formatStatusLabel(result.data.reason || 'Payment blocked'))
    } else {
      toast.success(method === 'comp' ? 'Booking comped' : 'Booking marked paid')
    }
    await refreshBookings()
  }, [refreshBookings])

  const handleRequestDoorPayment = useCallback((bookingId: string, method: 'cash' | 'card_terminal') => {
    setDoorPayment({ bookingId, method, amount: null, seats: null, onlineAmount: null, giveOnlinePrice: false, error: null })
    getEventBookingDoorCharge(bookingId)
      .then((result) => {
        setDoorPayment((current) => {
          if (!current || current.bookingId !== bookingId) return current
          return 'error' in result
            ? { ...current, error: result.error }
            : { ...current, amount: result.data.amount, seats: result.data.seats, onlineAmount: result.data.onlineAmount }
        })
      })
      .catch(() => {
        // A dropped connection: say so in the dialog rather than leaving it working forever.
        setDoorPayment((current) => (current && current.bookingId === bookingId
          ? { ...current, error: 'Could not work out the amount to record. Try again.' }
          : current))
      })
  }, [])

  // What the Cash Paid / Card Paid dialog will record: the door price, or the online price if ticked.
  const doorPaymentAmount = doorPayment?.giveOnlinePrice && doorPayment.onlineAmount !== null
    ? doorPayment.onlineAmount
    : doorPayment?.amount ?? null

  const handleConfirmDoorPayment = useCallback(async (): Promise<void> => {
    if (!doorPayment || doorPayment.amount === null) {
      throw new Error(doorPayment?.error ?? 'Still working out the amount. Try again in a moment.')
    }
    const online = doorPayment.giveOnlinePrice && doorPayment.onlineAmount !== null
    await handleMarkPaid(doorPayment.bookingId, doorPayment.method, online
      ? { confirmedAmount: doorPayment.onlineAmount ?? undefined, price: 'online' }
      : { confirmedAmount: doorPayment.amount, price: 'door' })
  }, [doorPayment, handleMarkPaid])

  const handleConfirmComp = useCallback(async (): Promise<void> => {
    if (!compBookingId) return
    const reason = compReason.trim()
    if (!reason) {
      throw new Error('Say why this booking is free.')
    }
    await handleMarkPaid(compBookingId, 'comp', { note: reason })
  }, [compBookingId, compReason, handleMarkPaid])

  /* ---- Marketing links ---- */

  const handleRegenerateLinks = useCallback(async () => {
    if (!event) return
    const result = await generateEventMarketingLinks(event.id)
    if (result.links) setLinks(result.links)
    if (result.error) {
      toast.error(result.error)
    } else if (result.links) {
      toast.success('Marketing links regenerated')
    }
  }, [event])

  const handleLinkGenerated = useCallback((link: EventMarketingLink) => {
    setLinks((prev) => [...prev, link])
  }, [])

  /* ---- Delete event ---- */

  const handleConfirmDeleteEvent = useCallback(() => {
    const eventId = event?.id
    if (!eventId) return
    startTransition(async () => {
      const result = await deleteEvent(eventId)
      if ('error' in result) {
        toast.error(result.error ?? 'Failed to delete event')
        return
      }

      toast.success('Event deleted successfully')
      router.push('/events')
      router.refresh()
    })
  }, [event, router])

  /* ---- Page chrome ---- */

  // One set of header props for every state, so the title and the way back never jump.
  const layoutProps = {
    title: event?.name ?? 'Event Details',
    backButton: { label: 'Back to Events', href: '/events' },
  }

  /* ---- Error / missing event ---- */

  if (initialError && !event) {
    return <PageLayout {...layoutProps} error={initialError} onRetry={() => router.refresh()} />
  }

  if (!event) {
    return <PageLayout {...layoutProps} error="Event not found" />
  }

  /* ================================================================ */
  /*  Render                                                          */
  /* ================================================================ */

  const attendeesSection = (
    <AttendeesTab
      event={event}
      visibleBookings={visibleBookings}
      showCancelled={showCancelled}
      onToggleCancelled={() => setShowCancelled((v) => !v)}
      canManage={permissions.canManage}
      totalSeats={totalSeats}
      activeBookingsCount={activeBookings.length}
      capacityPct={capacityPct}
      estimatedRevenue={estimatedRevenue}
      totalPaidAmount={totalPaidAmount}
      totalLinkClicks={totalLinkClicks}
      ticketTypes={ticketTypes}
      basketEligible={allowMultipleTicketTypes}
      onBookingCreated={refreshBookings}
      editingBookingId={editingBookingId}
      editSeatsValue={editSeatsValue}
      editSeatsError={editSeatsError}
      onEditSeatsValueChange={handleEditSeatsValueChange}
      onStartEditSeats={handleStartEditSeats}
      onSaveSeats={handleSaveSeats}
      onCancelEdit={() => {
        setEditingBookingId(null)
        setEditSeatsError(null)
      }}
      onCancelBooking={setCancellingBookingId}
      onMarkPaid={handleRequestDoorPayment}
      onRequestComp={(bookingId) => {
        setCompReason('')
        setCompBookingId(bookingId)
      }}
      onRefundBooking={(booking) => {
        setRefundingRequest(null)
        setRefundingBooking(booking)
      }}
      onDecideRefund={(booking, request) => {
        setRefundingRequest(request)
        setRefundingBooking(booking)
      }}
      onNoRefund={(booking, request) => {
        setNoRefundNote('')
        setNoRefundTarget({ booking, request })
      }}
      onChangeTickets={setChangeTicketsBooking}
      onEditNames={setAddDetailsBooking}
      onRebook={setRebookBookingId}
      onDeleteExpired={setDeletingBookingId}
      onStartTransfer={(bookingId) => setTransferRequest({ bookingId, eventId: event.id })}
      isPending={isPending}
    />
  )

  return (
    <PageLayout
      {...layoutProps}
      headerActions={
        <>
          {permissions.canEdit && (
            <Button variant="secondary" size="sm" icon={<Icon name="edit" size={14} />} onClick={() => setDrawerOpen(true)}>
              Edit
            </Button>
          )}
          {/* Cancel and Postpone live here, the one place for them: each shows who is affected
              first (BK-026, D8). */}
          {permissions.canEdit && (
            <EventLifecycleActions
              layout="header"
              eventId={event.id}
              status={event.event_status ?? 'scheduled'}
              onChanged={() => {
                void refreshEvent()
                void refreshBookings()
              }}
            />
          )}
          {canDeleteEvent && (
            <Button
              variant="danger"
              size="sm"
              icon={<Icon name="trash" size={14} />}
              onClick={() => setDeleteDialogOpen(true)}
              loading={isPending}
            >
              Delete
            </Button>
          )}
        </>
      }
    >
      {/* Parts of the page that failed to load. Each is a failure, not an empty section. */}
      {initialError && (
        <Alert tone="danger">{initialError}</Alert>
      )}

      {/* Private hires that night, and whether a whole-pub hire has stopped ticket sales (D24). */}
      <EventNightNotice date={event.date} eventId={event.id} initialResult={initialCards?.nightNotice} />

      {/* The food the kitchen cooks for this event, held back from online food bookings (D29). */}
      <KitchenLoadEditor
        title="Kitchen"
        summary={kitchen ?? null}
        loadFailed={kitchenError === true}
        automaticRule="Tick this when guests eat at the event. Left blank, each live ticket counts as one cover at the event's start."
        emptyReason="No kitchen covers are counted: guests do not eat at this event."
        withFoodSwitch
        canEdit={permissions.canManage}
        save={(input) => setEventKitchenLoad(event.id, input)}
        onSaved={() => router.refresh()}
      />

      {/* Tabs */}
      <Tabs
        tabs={[
          { id: 'overview', label: 'Overview', count: activeBookings.length },
          ...(showTicketTypesTab ? [{ id: 'ticket-types', label: 'Tickets' }] : []),
          { id: 'short-links', label: 'Short Links', count: totalLinkClicks || undefined },
          { id: 'marketing', label: 'Marketing' },
        ]}
        activeTab={activeTab}
        onTabChange={setActiveTab}
      />

      {/* Main content + checklist: a sticky right panel from lg up, below the content under lg. */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        {/* Tab content, taking the remaining space */}
        <div className={`flex-1 min-w-0 ${isPending ? 'opacity-50 pointer-events-none' : ''}`}>
          {activeTab === 'overview' && (
            <div className="flex flex-col gap-6">
              <EventGuestsNotReachedCard eventId={event.id} bookings={bookings} initialResult={overviewCards?.guestsNotReached} />
              <EventChangesAfterBookingCard eventId={event.id} initialResult={overviewCards?.changesAfterBooking} />
              {isEventDay && attendeesSection}
              <OverviewTab
                event={event}
                statusBadges={
                  // The event's status (and its price) shows in the first card, not the page header.
                  <>
                    <Badge tone={eventStatusTone(event.event_status)} dot>
                      {eventStatusLabel(event.event_status)}
                    </Badge>
                    {resolvedEventPrice === 0 && resolvedPaymentMode === 'free' ? (
                      <Badge tone="info">Free</Badge>
                    ) : resolvedEventPrice > 0 ? (
                      <Badge tone="neutral">{formatCurrency(resolvedEventPrice)}</Badge>
                    ) : null}
                    {ticketsNeedingDetails > 0 && (
                      <Badge tone="warning">
                        {ticketsNeedingDetails} {ticketsNeedingDetails === 1 ? 'ticket' : 'tickets'} missing details
                      </Badge>
                    )}
                  </>
                }
              />
              <PaidNeedsActionCard
                eventId={event.id}
                canManage={permissions.canManage}
                onResolved={refreshBookings}
                initialResult={overviewCards?.paymentExceptions}
              />
              <EventOutcomesCard
                event={event}
                bookings={bookings}
                canManage={permissions.canManage}
                onChanged={refreshBookings}
                initialDoorTakings={overviewCards?.doorTakings}
              />
              {!isEventDay && attendeesSection}
              <EventUnbookedRepliesCard eventId={event.id} initialResult={overviewCards?.unbookedReplies} />
              <EventGuestAnswersCard
                eventId={event.id}
                questions={event.booking_questions ?? []}
                bookings={activeBookings}
                canManage={permissions.canManage}
              />
              {marketingMessages && <MarketingMessagesCard messages={marketingMessages} />}
            </div>
          )}

          {activeTab === 'ticket-types' && showTicketTypesTab && event && (
            <div className="space-y-6">
              <EventTicketTypesCard
                eventId={event.id}
                initialTicketTypes={ticketTypes}
                canManage={permissions.canManage}
                allowMultiple={allowMultipleTicketTypes}
                event={event as TicketSettingsEvent}
                onTicketTypesChange={setTicketTypes}
              />
              <EventTicketSettings key={JSON.stringify([event.id, event.payment_mode, event.online_discount_type, event.online_discount_value, event.online_discount_ends_at, event.booking_questions, event.collect_guest_details])} event={event as TicketSettingsEvent} canManage={permissions.canManage} activeBookingCount={activeBookings.filter(booking => booking.is_reminder_only !== true).length} onSaved={refreshEvent} />
            </div>
          )}

          {activeTab === 'short-links' && (
            <ShortLinksTab links={links} totalClicks={totalLinkClicks} />
          )}

          {activeTab === 'marketing' && (
            <MarketingTab
              event={event}
              links={links}
              onRegenerate={handleRegenerateLinks}
              onLinkGenerated={handleLinkGenerated}
            />
          )}
        </div>

        {/* One checklist for every screen size, so it reads and saves once. */}
        <div className="w-full lg:sticky lg:top-6 lg:w-80 lg:shrink-0">
          <EventChecklistCard
            eventId={event.id}
            eventName={event.name}
            initialResult={initialCards?.checklist}
          />
        </div>
      </div>

      {/* Cancel confirmation dialog */}
      <ConfirmDialog
        open={cancellingBookingId !== null}
        onClose={() => setCancellingBookingId(null)}
        onConfirm={handleConfirmCancel}
        title="Cancel Booking"
        message={
          <div className="space-y-3">
            <p className="text-sm text-text-muted">
              Are you sure you want to cancel this booking? This action cannot be undone.
            </p>
            {cancelRefundLoading ? (
              <PageLoading inline label="Checking payment" className="py-4" />
            ) : cancelRefundInfo && cancelRefundInfo.maxRefundable > 0 ? (
              cancelRefundInfo.canRefund ? (
                <div className="space-y-2">
                  <Checkbox
                    label={`Issue a refund (paid ${formatCurrency(cancelRefundInfo.amountPaid)})`}
                    checked={cancelRefundOn}
                    onChange={setCancelRefundOn}
                  />
                  {cancelRefundOn && (
                    <div className="space-y-2 pl-7">
                      <Select
                        label="Refund"
                        value={cancelRefundMode}
                        onChange={(e) => {
                          const mode = e.target.value === 'partial' ? 'partial' : 'full'
                          setCancelRefundMode(mode)
                          if (mode === 'full' && cancelRefundInfo) {
                            setCancelRefundAmount(cancelRefundInfo.maxRefundable.toFixed(2))
                          }
                        }}
                        options={[
                          { value: 'full', label: `Full refund (${formatCurrency(cancelRefundInfo.maxRefundable)})` },
                          { value: 'partial', label: 'Partial refund' },
                        ]}
                      />
                      {cancelRefundMode === 'partial' && (
                        <Input
                          label="Refund amount (£)"
                          type="number"
                          min={0}
                          max={cancelRefundInfo.maxRefundable}
                          step="0.01"
                          value={cancelRefundAmount}
                          onChange={(e) => setCancelRefundAmount(e.target.value)}
                          placeholder="0.00"
                        />
                      )}
                      <p className="text-xs text-text-muted">
                        Up to {formatCurrency(cancelRefundInfo.maxRefundable)}. Policy suggests{' '}
                        {formatCurrency(cancelRefundInfo.policySuggestion)}.
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                <Alert tone="warning" size="sm">
                  This booking is paid ({formatCurrency(cancelRefundInfo.amountPaid)}). Only a manager can
                  cancel a paid booking, so the refund can be decided.
                </Alert>
              )
            ) : null}
          </div>
        }
        confirmLabel="Cancel Booking"
        cancelLabel="Keep Booking"
        tone="danger"
        loading={cancelRefundLoading || isPending}
      />

      {/* Delete an expired booking for good (owner, 18 November 2026). */}
      <ConfirmDialog
        open={deletingBookingId !== null}
        onClose={() => setDeletingBookingId(null)}
        onConfirm={handleConfirmDelete}
        title="Delete Booking"
        message={
          <div className="space-y-2">
            <p className="text-sm text-text-muted">
              Delete this expired booking? It disappears from the attendee list for good, along with its unpaid
              payment attempts and payment link. This cannot be undone.
            </p>
            <p className="text-sm text-text-muted">
              Messages already sent stay on the customer&apos;s record, and the customer is not told.
            </p>
          </div>
        }
        confirmLabel="Delete Booking"
        cancelLabel="Keep Booking"
        tone="danger"
        loading={isPending}
      />

      {/* Comp confirmation dialog: a free booking needs a reason (BK-217). */}
      <ConfirmDialog
        open={compBookingId !== null}
        onClose={() => setCompBookingId(null)}
        onConfirm={handleConfirmComp}
        title="Comp Booking"
        message={
          <div className="space-y-3">
            <p className="text-sm text-text-muted">
              Mark this booking as complimentary? It will be confirmed with no payment taken.
            </p>
            <Textarea
              label="Reason"
              hint="Required, so the free entry can be explained later."
              value={compReason}
              onChange={(e) => setCompReason(e.target.value)}
              maxLength={500}
              minRows={2}
              required
            />
          </div>
        }
        confirmLabel="Comp Booking"
        tone="primary"
      />

      {/* Cash Paid / Card Paid: show the amount before it is recorded (BK-217). */}
      <ConfirmDialog
        open={doorPayment !== null}
        onClose={() => setDoorPayment(null)}
        onConfirm={handleConfirmDoorPayment}
        title={doorPayment?.method === 'card_terminal' ? 'Record card payment' : 'Record cash payment'}
        message={
          doorPayment?.error ? (
            <Alert tone="danger" size="sm">{doorPayment.error}</Alert>
          ) : doorPayment?.amount === null || doorPayment?.amount === undefined ? (
            <PageLoading inline label="Working out the amount" className="py-4" />
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-text">
                Record {formatCurrency(doorPaymentAmount ?? doorPayment.amount)} paid{' '}
                {doorPayment.method === 'card_terminal' ? 'by card' : 'in cash'} for{' '}
                {doorPayment.seats === 1 ? '1 seat' : `${doorPayment.seats} seats`}? This confirms the booking.
              </p>
              {doorPayment.onlineAmount !== null && (
                <Checkbox
                  label={`Give the online price: ${formatCurrency(doorPayment.onlineAmount)} instead of ${formatCurrency(doorPayment.amount)}`}
                  description="The door price is the usual rule. This is noted on the payment."
                  checked={doorPayment.giveOnlinePrice}
                  onChange={(checked) => setDoorPayment((current) => (current ? { ...current, giveOnlinePrice: checked } : current))}
                />
              )}
            </div>
          )
        }
        confirmLabel={doorPaymentAmount != null ? `Record ${formatCurrency(doorPaymentAmount)}` : 'Record payment'}
        tone="primary"
      />

      {/* Take guests off, add guests or change a ticket type (BK-023) */}
      {changeTicketsBooking && (
        <ChangeTicketsDialog
          booking={changeTicketsBooking}
          onClose={() => setChangeTicketsBooking(null)}
          onDone={refreshBookings}
        />
      )}

      {/* A manager decides no refund is due on a waiting request (D7) */}
      <ConfirmDialog
        open={noRefundTarget !== null}
        onClose={() => setNoRefundTarget(null)}
        onConfirm={async () => {
          if (!noRefundTarget) return
          const result = await decideNoEventRefund({
            bookingId: noRefundTarget.booking.id,
            requestId: noRefundTarget.request.id,
            note: noRefundNote.trim(),
          })
          if ('error' in result) throw new Error(result.error)
          toast.success('Recorded: no refund.')
          setNoRefundTarget(null)
          await refreshBookings()
        }}
        title="No refund"
        tone="primary"
        confirmLabel="Record no refund"
        message={
          <div className="space-y-3">
            <p className="text-sm text-text">
              {noRefundTarget
                ? `${noRefundTarget.request.label}: up to ${formatCurrency(noRefundTarget.request.amount)} could have been refunded. Say why no refund is due.`
                : null}
            </p>
            <Textarea
              label="Reason"
              value={noRefundNote}
              maxLength={500}
              onChange={(event) => setNoRefundNote(event.target.value)}
            />
          </div>
        }
      />

      {/* Move a booking to another night (BK-028) */}
      {transferRequest && (
        <TransferBookingDialog
          request={transferRequest}
          onClose={() => setTransferRequest(null)}
          onDone={async () => {
            setTransferRequest(null)
            await refreshBookings()
          }}
        />
      )}

      {/* After-the-fact refund dialog */}
      {refundingBooking && (
        <RefundBookingDialog
          booking={refundingBooking}
          refundRequest={refundingRequest}
          onClose={() => {
            setRefundingBooking(null)
            setRefundingRequest(null)
          }}
          onDone={refreshBookings}
        />
      )}

      {/* A booking's guests and their answers, out of the list (owner, 9 November 2026; BK-016) */}
      {addDetailsBooking && (
        <GuestDetailsModal
          booking={addDetailsBooking}
          questions={event?.booking_questions ?? []}
          eventTakesGuestDetails={event ? requiresGuestDetails(event) : false}
          canEdit={permissions.canManage && canEditEventBookingGuestDetails(addDetailsBooking)}
          onClose={() => setAddDetailsBooking(null)}
          onSaved={refreshBookings}
        />
      )}

      {/* Start a lapsed booking again: tickets, then a payment link or cash or card now (owner, 9 November 2026) */}
      {rebookBookingId && (
        <RebookBookingDialog
          bookingId={rebookBookingId}
          onClose={() => setRebookBookingId(null)}
          onDone={refreshBookings}
        />
      )}

      {/* Delete event confirmation dialog */}
      <ConfirmDialog
        open={deleteDialogOpen}
        onClose={() => setDeleteDialogOpen(false)}
        onConfirm={handleConfirmDeleteEvent}
        title="Delete Event"
        message={`Delete "${event.name}"? This action cannot be undone. Events with active bookings must be cancelled before deletion.`}
        confirmLabel="Delete"
        tone="danger"
        loading={isPending}
      />

      {/* Edit event drawer */}
      {permissions.canEdit && drawerOpen && (
        <EventDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          event={event}
          categories={categories}
          onSave={handleDrawerSave}
          seatsSold={totalSeats}
        />
      )}
    </PageLayout>
  )
}
