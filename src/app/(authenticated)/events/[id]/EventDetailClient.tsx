'use client'

import { useState, useCallback, useTransition, useMemo, useEffect } from 'react'
import dynamic from 'next/dynamic'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  Alert,
  Card, CardHeader, CardBody,
  Checkbox,
  PageLayout,
  PageLoading,
  Stat,
  StatGrid,
  Tabs,
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell, TablePagination,
  Badge,
  Button,
  Dropdown,
  DropdownItem,
  IconButton,
  Input,
  Select,
  ConfirmDialog,
  Textarea,
  CustomerLink,
  DescriptionList,
  Empty,
  LinkButton,
  SearchInput,
  toast,
} from '@/ds'
import type { DescriptionListItem } from '@/ds'
import { Icon } from '@/ds/icons'
import type { Event } from '@/types/database'
import type { EventBookingRow } from '@/app/actions/event-bookings-staff'
import { filterEventBookings } from '@/lib/events/attendee-search'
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
import {
  generateEventMarketingLinks,
} from '@/app/actions/event-marketing-links'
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
import { AddManualBookingForm } from './AddManualBookingForm'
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
import { EventMarketingLinksCard } from '@/components/features/events/EventMarketingLinksCard'
import { EventPromotionContentCard } from '@/components/features/events/EventPromotionContentCard'
import { EventArtworkDownloadsCard } from '@/components/features/events/EventArtworkDownloadsCard'
import { EventChecklistCard, type EventChecklistResult } from '@/components/features/events/EventChecklistCard'
import { BookingContactEmailNotice } from '@/components/features/bookings/BookingContactEmailNotice'
import { usePermissions } from '@/contexts/PermissionContext'
import { formatDateInLondon, formatTime12Hour, formatDateTime12Hour, getTodayIsoDate } from '@/lib/dateUtils'
import { resolveEventOnlineDiscountAmount, resolveEventPaymentMode, resolveEventPriceAmount, resolveEventTicketPriceAmount } from '@/lib/events/pricing'
import { buildEventBookingStats } from '@/lib/events/stats'
import {
  canEditEventBookingSeats,
  describeEventBookingPayment,
  describeEventBookingSeats,
  describeEventBookingStatus,
  canEditEventBookingGuestDetails,
  hasEventBookingGuestDetails,
  isChangeableEventBooking,
} from '@/lib/events/booking-list-display'
import {
  eventBookingStatusTone,
  eventLinkTypeTone,
  eventStatusLabel,
  eventStatusTone,
} from '../_shared/status-ui'
import { messageDeliveryStatusLabel, messageDeliveryStatusTone } from '@/lib/messages/status-ui'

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
const TextBookersDialog = dynamic(() => import('./TextBookersDialog').then((mod) => mod.TextBookersDialog), { ssr: false })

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

function formatStatusLabel(status: string | null | undefined): string {
  if (!status) return 'Unknown'
  return status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function formatCurrency(amount: number | null | undefined): string {
  if (amount === null || amount === undefined) return '-'
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(amount)
}

function formatBookingCreated(createdAt: string | null | undefined): string {
  if (!createdAt) return '-'
  return formatDateInLondon(createdAt, { day: 'numeric', month: 'short', year: 'numeric' })
}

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

function copyToClipboard(text: string, label: string): void {
  navigator.clipboard.writeText(text).then(
    () => toast.success(`${label} copied to clipboard`),
    () => toast.error('Failed to copy to clipboard'),
  )
}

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

/* ================================================================== */
/*  Overview Tab                                                       */
/* ================================================================== */

function OverviewTab({ event, statusBadges }: { event: Event; statusBadges: React.ReactNode }) {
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

/* ================================================================== */
/*  Short Links Tab                                                    */
/* ================================================================== */

function ShortLinksTab({ links, totalClicks }: { links: EventMarketingLink[]; totalClicks: number }) {
  const sortedLinks = useMemo(
    () => [...links].sort((a, b) => (b.clickCount ?? 0) - (a.clickCount ?? 0)),
    [links],
  )

  return (
    <div className="space-y-6">
      <StatGrid columns={3}>
        <Stat label="Total Clicks" value={totalClicks.toLocaleString()} />
        <Stat label="Active Links" value={links.length} />
        <Stat label="Avg. Clicks/Link" value={links.length > 0 ? Math.round(totalClicks / links.length) : 0} />
      </StatGrid>

      <Card>
        <CardHeader title="Click Breakdown by Channel" />
        {sortedLinks.length === 0 ? (
          <Empty size="sm" title="No links yet" description="No marketing links have been generated for this event yet." />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Channel</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Short URL</TableHead>
                <TableHead align="right">Clicks</TableHead>
                <TableHead>Last Clicked</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedLinks.map((link) => (
                <TableRow key={link.id}>
                  <TableCell>
                    <span className="font-medium text-text-strong">{link.label}</span>
                  </TableCell>
                  <TableCell>
                    <Badge tone={eventLinkTypeTone(link.type)} size="sm">
                      {link.type === 'digital' ? 'Digital' : 'Print'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-text-muted font-mono">{link.shortCode}</span>
                      <CopyButton text={link.shortUrl} label="Short URL" />
                    </div>
                  </TableCell>
                  <TableCell align="right">
                    <span className={`font-semibold ${link.clickCount > 0 ? 'text-text-strong' : 'text-text-muted'}`}>
                      {link.clickCount.toLocaleString()}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="text-xs text-text-muted">
                      {link.lastClickedAt ? formatDateInLondon(link.lastClickedAt) : '-'}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  )
}

/* ================================================================== */
/*  Attendees Tab                                                      */
/* ================================================================== */

function AttendeesTab({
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

/* ================================================================== */
/*  Sent Marketing Messages                                            */
/* ================================================================== */

function formatMarketingTemplateLabel(templateKey: string): string {
  const labels: Record<string, string> = {
    bulk_sms_campaign: 'Bulk campaign',
    event_cross_promo_14d: 'Cross-promo 14d',
    event_cross_promo_14d_paid: 'Cross-promo 14d paid',
    event_general_promo_14d: 'General promo 14d',
    event_general_promo_14d_paid: 'General promo 14d paid',
    event_reminder_promo_7d: 'Promo reminder 7d',
    event_reminder_promo_7d_paid: 'Promo reminder 7d paid',
    event_reminder_promo_3d: 'Promo reminder 3d',
    event_reminder_promo_3d_paid: 'Promo reminder 3d paid',
    event_last_push: 'Last push',
    event_last_push_paid: 'Last push paid',
  }

  return labels[templateKey] ?? formatStatusLabel(templateKey)
}

function MarketingMessagesCard({ messages }: { messages: EventMarketingMessage[] }) {
  const sortedMessages = useMemo(
    () => [...messages].sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime()),
    [messages],
  )

  return (
    <Card>
      <CardHeader
        title="Sent Marketing Messages"
        action={messages.length > 0 ? (
          <Badge tone="info" size="sm">{messages.length}</Badge>
        ) : null}
      />
      <CardBody>
        {sortedMessages.length === 0 ? (
          <Empty
            size="sm"
            title="No marketing messages yet"
            description="No event marketing SMS messages have been logged for this event yet."
          />
        ) : (
          <ul className="divide-y divide-border">
            {sortedMessages.map((message) => {
              const recipient = message.customerName || message.recipientPhone || 'Unknown recipient'
              const hasBody = Boolean(message.body?.trim())

              return (
                <li key={message.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="info" size="sm">
                      {formatMarketingTemplateLabel(message.templateKey)}
                    </Badge>
                    <Badge tone={messageDeliveryStatusTone(message.status)} size="sm">
                      {messageDeliveryStatusLabel(message.status)}
                    </Badge>
                    <span className="text-xs text-text-muted">
                      Sent {formatDateInLondon(message.sentAt, {
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    <span className="text-xs text-text-muted">to {recipient}</span>
                  </div>
                  <p className={`mt-2 whitespace-pre-wrap break-words text-sm ${hasBody ? 'text-text' : 'text-text-muted italic'}`}>
                    {hasBody ? message.body : 'Message body was not logged, but the marketing send was recorded.'}
                  </p>
                </li>
              )
            })}
          </ul>
        )}
      </CardBody>
    </Card>
  )
}

/* ================================================================== */
/*  Marketing Tab                                                      */
/* ================================================================== */

function MarketingTab({
  event,
  links,
  onRegenerate,
  onLinkGenerated,
}: {
  event: Event
  links: EventMarketingLink[]
  onRegenerate: () => Promise<void>
  onLinkGenerated: (link: EventMarketingLink) => void
}) {
  return (
    <div className="space-y-6">
      <EventArtworkDownloadsCard event={event} />

      <EventMarketingLinksCard
        links={links}
        eventId={event.id}
        onRegenerate={onRegenerate}
        onLinkGenerated={onLinkGenerated}
      />

      <EventPromotionContentCard
        eventId={event.id}
        eventName={event.name}
        brief={event.brief}
        marketingLinks={links}
        facebookName={event.facebook_event_name}
        facebookDescription={event.facebook_event_description}
        googleTitle={event.gbp_event_title}
        googleDescription={event.gbp_event_description}
      />
    </div>
  )
}

/* ================================================================== */
/*  Shared sub-components                                              */
/* ================================================================== */

/** A value with something beside it: a copy button or a small badge. */
function ValueWithExtra({ value, children }: { value: string; children?: React.ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 break-words">{value}</span>
      {children}
    </span>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => copyToClipboard(text, label)}
      icon={<Icon name="copy" size={14} />}
      // Icon-only buttons are named in sentence case ("Copy booking URL").
      label={`Copy ${label.replace(/^\w/, (first) => first.toLowerCase())}`}
      className="text-text-muted hover:text-text"
    />
  )
}
