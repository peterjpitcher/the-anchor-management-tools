'use client'

import { useCallback, useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { toast, Icon } from '@/ds'
import { formatDateFull, formatTime12Hour } from '@/lib/dateUtils'
import { formatCurrency } from '@/lib/format'
import {
  deletePrivateBooking,
  cancelPrivateBooking,
  extendBookingHold,
  getCancellationPreview,
} from '@/app/actions/privateBookingActions'
import DeleteBookingButton from '@/components/private-bookings/DeleteBookingButton'
import { CancellationReasonFields } from '@/components/private-bookings/CancellationReasonFields'
import {
  resolvePrivateBookingCancellationReason,
  type PrivateBookingCancellationReasonCode,
} from '@/lib/private-bookings/cancellation-reasons'
import {
  fetchPrivateBookings,
  type PrivateBookingDashboardItem,
} from '@/app/actions/private-bookings-dashboard'
import { formatDistanceToNowStrict } from 'date-fns'
import { usePermissions } from '@/contexts/PermissionContext'

import {
  Alert,
  Badge,
  Button,
  LinkButton,
  Spinner,
  SearchInput,
  ConfirmDialog,
  Drawer,
  Modal,
  Select,
  Field,
  Textarea,
  Empty,
} from '@/ds/primitives'

import {
  PageLayout,
  FormFooter,
  Segmented,
  Card,
  CardHeader,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TablePagination,
  CustomerLink,
} from '@/ds/composites'

import {
  privateBookingPaymentTextClass,
  privateBookingPaymentTone,
  privateBookingStatusLabel,
  privateBookingStatusTone,
} from '../_shared/status-ui'
import { privateBookingsNav } from '../_shared/nav'
import {
  DATE_FILTER_OPTIONS,
  DEFAULT_LIST_FILTERS,
  STATUS_FILTER_OPTIONS,
  activeFilterCount as countActiveFilters,
  listQueryOptions,
  parseListFilters,
  sameListFilters,
  serialiseListFilters,
  type ListDateFilter,
  type ListFilters,
  type ListStatusFilter,
} from '../_shared/list-filters'

/* ---------- Constants ---------- */

const DEFAULT_PAGE_SIZE = 20

/** The browser-only "Hide" list this page used to keep. Retired 16 December 2026: cancelled
 * bookings are now left out by the Active filter, for everyone, so nothing vanishes in one browser. */
const RETIRED_HIDDEN_KEY = 'pb_hidden_cancelled_ids'

/* ---------- Helpers ---------- */

const toNumber = (value: number | string | null | undefined): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string') { const p = Number(value); return Number.isFinite(p) ? p : 0 }
  return 0
}


const getHoldExpiryCountdown = (holdExpiry: string | null | undefined): string | null => {
  if (!holdExpiry) return null
  const expiry = new Date(holdExpiry)
  if (Number.isNaN(expiry.getTime())) return null
  const relative = formatDistanceToNowStrict(expiry, { addSuffix: true })
  const prefix = expiry.getTime() <= Date.now() ? 'Hold expired' : 'Hold expires'
  return `${prefix} ${relative}`
}

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debouncedValue, setDebouncedValue] = useState(value)
  useEffect(() => {
    const handler = setTimeout(() => setDebouncedValue(value), delay)
    return () => clearTimeout(handler)
  }, [value, delay])
  return debouncedValue
}

/* ---------- Types ---------- */

interface PrivateBookingsClientProps {
  permissions: {
    hasCreatePermission: boolean
    hasDeletePermission: boolean
    hasEditPermission: boolean
  }
  initialBookings: PrivateBookingDashboardItem[]
  initialTotalCount: number
  /** Bookings waiting on staff or a manager, across every page; null when it could not be worked out. */
  initialAttentionCount?: number | null
  /** The filters the server rendered the first page with, read from the address. */
  initialFilters?: ListFilters
  pageSize: number
  initialError?: string | null
}

type FetchParams = ListFilters

type CancellationPreview = Awaited<ReturnType<typeof getCancellationPreview>>

// Outcomes that need a decision the list cannot offer: retaining part of the
// deposit is a General Manager call, and a disputed booking has to be reviewed
// by hand. Both live on the booking page, so send staff there.
const OUTCOMES_NEEDING_THE_BOOKING_PAGE = new Set(['gm_review_required', 'manual_review'])

const ROOM_PROBLEM_LABELS: Record<string, string> = {
  no_room: 'No room booked',
  no_guest_count: 'No guest count',
  over_capacity: 'More guests than the room holds',
}

/**
 * Red flags for a draft or confirmed hire (review BK-005 and BK-007): a paid deposit that did not
 * confirm the booking, no room, no guest count, or more guests than the rooms hold. The booking
 * page says why and what to do.
 */
function HireAttentionBadges({
  attention,
  className = 'mt-1',
  includeContract = false,
}: {
  attention: PrivateBookingDashboardItem['hire_attention']
  className?: string
  /** On phones, where there is no Contract column, a missing contract shows here too. */
  includeContract?: boolean
}): React.ReactElement | null {
  if (!attention) return null
  const labels = [
    ...(attention.paidNotConfirmed ? ['Deposit paid, not confirmed'] : []),
    ...attention.roomProblems.map((code) => ROOM_PROBLEM_LABELS[code] ?? code),
    ...(includeContract && attention.contractNotSentAfterDeposit ? ['Contract not sent'] : []),
  ]
  if (labels.length === 0) return null
  return (
    <div className={`${className} flex flex-wrap gap-1`}>
      {labels.map((label) => (
        <Badge key={label} tone="danger" size="sm">{label}</Badge>
      ))}
    </div>
  )
}

/**
 * What the booking needs next, as one line in the row (next-step.ts). Red-toned when staff or a
 * manager have to act; plain when the customer is the one being waited on.
 */
function NextStepLine({ next, className = 'mt-1' }: { next: PrivateBookingDashboardItem['next_step']; className?: string }): React.ReactElement | null {
  if (!next || next.waitingOn === 'nobody') return null
  const mine = next.waitingOn === 'staff' || next.waitingOn === 'manager'
  return (
    <div className={`${className} text-meta font-medium truncate ${mine ? 'text-warning-fg' : 'text-text-muted'}`} title={next.headline}>
      {next.headline}
    </div>
  )
}

/**
 * The Contract column (review BK-006, owner decision D25): accepted, sent, or not sent. Not sent is
 * red once the deposit is confirmed, paid or waived, because the booking cannot be confirmed until
 * the contract has been sent or recorded as accepted another way.
 */
function ContractStatus({ attention }: { attention: PrivateBookingDashboardItem['hire_attention'] }): React.ReactElement | null {
  if (!attention) return null
  if (attention.contract === 'accepted') return <Badge tone="success" size="sm">Accepted</Badge>
  if (attention.contract === 'sent') return <Badge tone="info" size="sm">Sent</Badge>
  return (
    <Badge tone={attention.contractNotSentAfterDeposit ? 'danger' : 'neutral'} size="sm">
      Not sent
    </Badge>
  )
}

/* ---------- Component ---------- */

export default function PrivateBookingsClient({
  permissions,
  initialBookings,
  initialTotalCount,
  initialAttentionCount = null,
  initialFilters = DEFAULT_LIST_FILTERS,
  pageSize,
  initialError,
}: PrivateBookingsClientProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { hasPermission } = usePermissions()
  const canViewReports = hasPermission('reports', 'view')
  const canViewSmsQueue =
    hasPermission('private_bookings', 'view_sms_queue') || hasPermission('private_bookings', 'manage')
  const canOpenSettings = (['manage', 'manage_catering', 'manage_vendors', 'manage_spaces'] as const).some(
    (action) => hasPermission('private_bookings', action),
  )

  /* --- Data state --- */
  const [bookings, setBookings] = useState<PrivateBookingDashboardItem[]>(initialBookings)
  const [totalCount, setTotalCount] = useState(initialTotalCount)
  const [attentionCount, setAttentionCount] = useState<number | null>(initialAttentionCount)
  const [loadError, setLoadError] = useState<string | null>(initialError ?? null)

  /* --- Filter state --- */
  const [statusFilter, setStatusFilter] = useState<ListStatusFilter>(initialFilters.status)
  const [dateFilter, setDateFilter] = useState<ListDateFilter>(initialFilters.dateFilter)
  const [needsAttention, setNeedsAttention] = useState(initialFilters.needsAttention)
  const [searchTerm, setSearchTerm] = useState(initialFilters.search)
  const [searchDraft, setSearchDraft] = useState(initialFilters.search)
  const [currentPage, setCurrentPage] = useState(initialFilters.page)
  const [isPending, startTransition] = useTransition()

  /* --- Action state --- */
  const [cancelConfirmBookingId, setCancelConfirmBookingId] = useState<string | null>(null)
  // Cancelling has money consequences (refund, deposit retention) and texts the
  // customer, so the list shows the same preview the booking page does rather
  // than asking staff to confirm something they cannot see.
  const [cancelPreview, setCancelPreview] = useState<CancellationPreview | null>(null)
  // Why it is being cancelled: required, from the fixed list (growth review, 13 November 2026).
  const [cancelReasonCode, setCancelReasonCode] = useState<PrivateBookingCancellationReasonCode | ''>('')
  const [cancelReasonNote, setCancelReasonNote] = useState('')
  const [cancelPreviewLoading, setCancelPreviewLoading] = useState(false)
  const cancelPreviewRequestRef = useRef<string | null>(null)
  const [extendingHoldId, setExtendingHoldId] = useState<string | null>(null)
  // Extending a hold requires a recorded reason (SOP), collected in a modal
  const [extendHoldTarget, setExtendHoldTarget] = useState<{ bookingId: string; days: 7 | 14 | 30 } | null>(null)
  const [extendHoldReason, setExtendHoldReason] = useState('')
  const [extendingHold, setExtendingHold] = useState(false)
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false)

  /* --- The retired browser-only Hide list: clear it so nothing stays hidden in this browser --- */
  useEffect(() => {
    try { localStorage.removeItem(RETIRED_HIDDEN_KEY) } catch { /* storage unavailable: nothing to clear */ }
  }, [])

  /* --- Derived --- */
  const effectivePageSize = pageSize || DEFAULT_PAGE_SIZE
  const totalPages = Math.max(1, Math.ceil(totalCount / effectivePageSize))
  const visibleBookings = bookings
  // A typed search looks across every booking; the status, date and attention filters stand aside.
  const searching = searchDraft.trim().length > 0
  const loading = isPending
  const debouncedSearch = useDebouncedValue(searchDraft, 300)

  /* --- Fetching --- */
  const runFetch = useCallback(
    (params: FetchParams) => {
      setSearchTerm(params.search)
      setCurrentPage(params.page)
      setLoadError(null)
      // The filters are kept in the address (replaced, not pushed, so Back leaves the list rather
      // than stepping through every filter change). Next's router does not re-run the page for it.
      const query = serialiseListFilters(params)
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}`)

      startTransition(async () => {
        const result = await fetchPrivateBookings({
          ...listQueryOptions(params),
          pageSize: effectivePageSize,
        })

        if ('error' in result) {
          toast.error(result.error ?? 'Failed to load private bookings.')
          if (bookings.length === 0) setLoadError(result.error ?? 'Failed to load private bookings.')
          return
        }

        setBookings(result.data)
        setTotalCount(result.totalCount)
        setAttentionCount(result.attentionCount ?? null)
      })
    },
    [effectivePageSize, bookings.length],
  )

  const fetchWithState = useCallback(
    (overrides: Partial<FetchParams> = {}) => {
      runFetch({
        status: overrides.status ?? statusFilter,
        dateFilter: overrides.dateFilter ?? dateFilter,
        search: overrides.search ?? searchTerm,
        page: overrides.page ?? currentPage,
        needsAttention: overrides.needsAttention ?? needsAttention,
      })
    },
    [statusFilter, dateFilter, searchTerm, currentPage, needsAttention, runFetch],
  )

  /* --- Back from a booking: the address is the truth ---
     Going Back restores the address a person left, but Next may hand this page the first page it
     rendered earlier. If the address asks for other filters than the ones on screen, fetch them. */
  const checkedAddress = useRef(false)
  useEffect(() => {
    if (checkedAddress.current) return
    checkedAddress.current = true
    const fromAddress = parseListFilters(searchParams)
    if (sameListFilters(fromAddress, initialFilters)) return
    setStatusFilter(fromAddress.status)
    setDateFilter(fromAddress.dateFilter)
    setNeedsAttention(fromAddress.needsAttention)
    setSearchDraft(fromAddress.search)
    runFetch(fromAddress)
    // Read once, on arrival.
  }, [])

  /* --- Debounced search effect --- */
  useEffect(() => {
    // Act only once the debounce has caught up with the box. A filter click clears the search at
    // once; acting on the stale debounced text would fetch the old search again for a moment.
    if (debouncedSearch !== searchDraft) return
    const trimmed = debouncedSearch.trim()
    if (trimmed === searchTerm) return
    fetchWithState({ search: trimmed, page: 1 })
  }, [debouncedSearch, searchDraft, searchTerm, fetchWithState])

  /* --- Handlers --- */
  // Choosing a filter while a search is typed ends the search: the filter is what was asked for.
  const handleStatusChange = (value: string) => {
    const v = value as ListStatusFilter
    setStatusFilter(v)
    setNeedsAttention(false)
    setSearchDraft('')
    fetchWithState({ status: v, page: 1, needsAttention: false, search: '' })
  }

  // Needs Attention is a view of its own beside the status filters: it shows what is waiting on
  // staff or a manager whatever its status or date, soonest event first.
  const handleNeedsAttentionToggle = () => {
    const next = !needsAttention
    setNeedsAttention(next)
    setSearchDraft('')
    fetchWithState({ needsAttention: next, page: 1, search: '' })
  }

  const handleDateFilterChange = (value: string) => {
    const v = value as ListDateFilter
    setDateFilter(v)
    setSearchDraft('')
    fetchWithState({ dateFilter: v, page: 1, search: '' })
  }

  const handleClearFilters = () => {
    setStatusFilter(DEFAULT_LIST_FILTERS.status)
    setDateFilter(DEFAULT_LIST_FILTERS.dateFilter)
    setSearchDraft('')
    setNeedsAttention(false)
    fetchWithState({ ...DEFAULT_LIST_FILTERS })
  }

  const handleDeleteBooking = async (bookingId: string) => {
    const result = await deletePrivateBooking(bookingId)
    if (result.error) { toast.error(result.error ?? 'Failed to delete booking.'); return }
    toast.success('Booking deleted successfully')
    const nextPage = bookings.length === 1 && currentPage > 1 ? currentPage - 1 : currentPage
    fetchWithState({ page: nextPage })
  }

  const handleCancelRequest = async (bookingId: string) => {
    setCancelConfirmBookingId(bookingId)
    setCancelPreview(null)
    setCancelReasonCode('')
    setCancelReasonNote('')
    setCancelPreviewLoading(true)
    cancelPreviewRequestRef.current = bookingId

    let preview: CancellationPreview
    try {
      preview = await getCancellationPreview(bookingId)
    } catch {
      // A failed request says so in the dialog rather than leaving it waiting forever.
      preview = {
        outcome: null,
        refund_amount: 0,
        retained_amount: 0,
        deposit_deduction: 0,
        max_retainable: 0,
        preview_body: null,
        error: 'The cancellation could not be worked out. Close this and try again.',
      }
    }
    // Ignore a preview that arrives after the dialog moved on to another booking
    if (cancelPreviewRequestRef.current !== bookingId) return
    setCancelPreview(preview)
    setCancelPreviewLoading(false)
  }

  const closeCancelDialog = () => {
    cancelPreviewRequestRef.current = null
    setCancelConfirmBookingId(null)
    setCancelPreview(null)
    setCancelPreviewLoading(false)
  }

  // Some outcomes need a decision on the booking itself, so the list sends staff there instead.
  const cancelNeedsBookingPage = Boolean(
    cancelPreview?.outcome && OUTCOMES_NEEDING_THE_BOOKING_PAGE.has(cancelPreview.outcome),
  )

  const handleExtendHoldRequest = (bookingId: string, days: 7 | 14 | 30) => {
    setExtendHoldReason('')
    setExtendHoldTarget({ bookingId, days })
  }

  const handleExtendHoldConfirm = async () => {
    if (!extendHoldTarget || extendingHold) return
    const reason = extendHoldReason.trim()
    if (!reason) { toast.error('Please record a reason for extending the hold'); return }
    const { bookingId, days } = extendHoldTarget
    setExtendingHold(true)
    setExtendingHoldId(bookingId)
    try {
      const result = await extendBookingHold(bookingId, days, reason)
      if ('error' in result && result.error) { toast.error(result.error); return }
      const notToldBecauseDepositUnconfirmed =
        'guestNotNotifiedReason' in result && result.guestNotNotifiedReason === 'deposit_to_be_confirmed'
      toast.success(
        notToldBecauseDepositUnconfirmed
          ? `Hold extended by ${days} days. The guest was not told, because their deposit is still to be confirmed.`
          : `Hold extended by ${days} days${'smsSent' in result && result.smsSent ? ' -- customer notified by SMS' : ''}`,
      )
      setExtendHoldTarget(null)
      fetchWithState({ page: currentPage })
    } finally {
      setExtendingHold(false)
      setExtendingHoldId(null)
    }
  }


  /* --- Status filter: a Segmented, because the section tab row is this page's one tab row --- */
  const statusOptions = STATUS_FILTER_OPTIONS.map((option) => ({ id: option.id, label: option.label }))
  const dateOptions = DATE_FILTER_OPTIONS.map((option) => ({ value: option.value, label: option.label }))

  const extendHoldOptions = [
    { value: '7', label: '+7 days' },
    { value: '14', label: '+14 days' },
    { value: '30', label: '+30 days' },
  ]

  // Only a draft still waiting for its deposit has a hold to extend (BK-068): a paid or waived
  // deposit has none, and extending one armed the job that cancels lapsed holds.
  const canExtendHold = (booking: { status?: string | null; deposit_paid_date?: string | null; deposit_waived?: boolean | null }) =>
    booking.status === 'draft' && !booking.deposit_paid_date && booking.deposit_waived !== true

  // The extend-hold picker in each row: choosing a number of days opens the reason dialog.
  const renderExtendHoldSelect = (bookingId: string) => (
    <Select
      aria-label="Extend hold"
      title="Extend hold"
      disabled={extendingHoldId === bookingId}
      defaultValue=""
      placeholder="Extend hold..."
      options={extendHoldOptions}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        const days = Number(e.target.value) as 7 | 14 | 30
        if (days) { handleExtendHoldRequest(bookingId, days); e.target.value = '' }
      }}
      className="h-btn-h-sm w-auto text-xs"
    />
  )

  const activeFilterCount = countActiveFilters({ status: statusFilter, dateFilter, search: searchDraft, needsAttention, page: 1 })

  return (
    <PageLayout
      title="Private Bookings"
      subtitle="Bookings: venue hire and events"
      navItems={privateBookingsNav({ canViewSmsQueue, canViewReports, canOpenSettings })}
      headerActions={
        permissions.hasCreatePermission ? (
          <LinkButton href="/private-bookings/new" variant="primary" size="sm" icon={<Icon name="plus" size={16} />}>
            New Booking
          </LinkButton>
        ) : undefined
      }
    >
      {/* Cancel booking: same preview the booking page shows before committing. A yes/no
          confirmation, so the DS ConfirmDialog: a refused cancellation shows in place and the
          dialog stays open. When the outcome needs a decision on the booking itself, the confirm
          button opens the booking instead. */}
      <ConfirmDialog
        open={cancelConfirmBookingId !== null}
        onClose={closeCancelDialog}
        onConfirm={async () => {
          if (!cancelConfirmBookingId) return
          if (cancelNeedsBookingPage) {
            router.push(`/private-bookings/${cancelConfirmBookingId}`)
            return
          }
          // Thrown so the dialog shows it in place and stays open; the server checks it again.
          const reason = resolvePrivateBookingCancellationReason({ code: cancelReasonCode, note: cancelReasonNote })
          if (!reason.ok) throw new Error(reason.error)
          const result = await cancelPrivateBooking(cancelConfirmBookingId, {
            code: cancelReasonCode as PrivateBookingCancellationReasonCode,
            note: cancelReasonNote,
          })
          if ('error' in result && result.error) throw new Error(result.error)
          toast.success('Booking cancelled and customer notified')
          fetchWithState({ page: currentPage })
        }}
        title="Cancel Booking"
        confirmLabel={cancelNeedsBookingPage ? 'Open the Booking' : 'Cancel Booking'}
        cancelLabel="Keep Booking"
        tone={cancelNeedsBookingPage ? 'primary' : 'danger'}
        // While the outcome is being worked out there is nothing to confirm yet.
        loading={cancelPreviewLoading}
        message={
          <div className="space-y-4">
            {cancelPreviewLoading && (
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <Spinner size="sm" />
                Working out what the customer will be told…
              </div>
            )}

            {cancelPreview?.error && (
              <Alert tone="danger" size="sm">{cancelPreview.error}</Alert>
            )}

            {cancelPreview && !cancelPreview.error && (
              <div className="space-y-3">
                {cancelPreview.pricing_hidden === true && (
                  <p className="text-sm text-text-muted">
                    Refund amounts, and a guest message that names one, are shown only to staff
                    with pricing access.
                  </p>
                )}
                {(cancelPreview.refund_amount > 0 || cancelPreview.retained_amount > 0) && (
                  <div className="text-sm text-text">
                    {cancelPreview.refund_amount > 0 && (
                      <div>Refund due: <span className="font-medium">{formatCurrency(cancelPreview.refund_amount)}</span></div>
                    )}
                    {cancelPreview.retained_amount > 0 && (
                      <div>Retained from the deposit: <span className="font-medium">{formatCurrency(cancelPreview.retained_amount)}</span></div>
                    )}
                  </div>
                )}

                {cancelPreview.preview_body && (
                  <div>
                    <div className="text-xs font-medium text-text-muted mb-1">The customer will be texted:</div>
                    <p className="text-sm text-text bg-surface-2 border border-border rounded-default p-3 whitespace-pre-wrap">
                      {cancelPreview.preview_body}
                    </p>
                  </div>
                )}

                {cancelNeedsBookingPage && (
                  <Alert tone="warning" size="sm">
                    This one needs a decision on the booking itself (how much of the deposit is
                    kept, or a payment dispute to review). Open the booking to cancel it.
                  </Alert>
                )}
              </div>
            )}

            {/* Whenever this dialog can cancel, even if the outcome could not be worked out: the
                reason is required, so staff must always be able to give it. */}
            {!cancelPreviewLoading && !cancelNeedsBookingPage && (
              <CancellationReasonFields
                code={cancelReasonCode}
                note={cancelReasonNote}
                onCodeChange={setCancelReasonCode}
                onNoteChange={setCancelReasonNote}
              />
            )}

            <p className="text-sm text-text-muted">This cannot be undone.</p>
          </div>
        }
      />

      {/* Extend hold: a reason is required (recorded in the audit trail) */}
      <Modal
        open={extendHoldTarget !== null}
        onClose={() => setExtendHoldTarget(null)}
        title={extendHoldTarget ? `Extend Hold by ${extendHoldTarget.days} Days` : 'Extend Hold'}
        footer={
          <>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setExtendHoldTarget(null)}
              disabled={extendingHold}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={handleExtendHoldConfirm}
              loading={extendingHold}
              disabled={extendingHold || !extendHoldReason.trim()}
            >
              Extend Hold
            </Button>
          </>
        }
      >
        <Field
          label="Reason for extending the hold"
          required
          hint="Recorded against the booking's audit trail."
        >
          <Textarea
            value={extendHoldReason}
            onChange={(e) => setExtendHoldReason(e.target.value)}
            rows={2}
            placeholder="e.g. Customer confirming numbers after the weekend"
            disabled={extendingHold}
          />
        </Field>
      </Modal>

      {loadError && (
        <Alert tone="danger" title="Could not load private bookings">
          {loadError}
          <div className="mt-3">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => runFetch({ status: statusFilter, dateFilter, search: searchTerm, page: currentPage, needsAttention })}
            >
              Try Again
            </Button>
          </div>
        </Alert>
      )}

      {/* Filters, directly above the list they filter. Each one works on its own: the list opens on
          the active (draft and confirmed) bookings at any date, and a search looks across every booking. */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Search" className="w-full sm:w-80">
            <SearchInput
              value={searchDraft}
              onChange={setSearchDraft}
              placeholder="Name, email, phone or event"
            />
          </Field>

          <div className={searching ? 'flex max-w-full flex-wrap items-end gap-3 opacity-60' : 'flex max-w-full flex-wrap items-end gap-3'}>
            <Segmented
              aria-label="Status"
              options={statusOptions}
              value={needsAttention || searching ? '' : statusFilter}
              onChange={handleStatusChange}
            />

            <Field label="Date" className="hidden sm:flex w-40">
              <Select
                value={dateFilter}
                onChange={(e) => handleDateFilterChange(e.target.value)}
                options={dateOptions}
                disabled={needsAttention}
              />
            </Field>

            <Button
              variant={needsAttention && !searching ? 'primary' : 'secondary'}
              aria-pressed={needsAttention && !searching}
              onClick={handleNeedsAttentionToggle}
              disabled={loading}
            >
              Needs Attention
              {attentionCount !== null && (
                <Badge tone={needsAttention && !searching ? 'neutral' : attentionCount > 0 ? 'warning' : 'neutral'} size="sm" className="ml-1">
                  {attentionCount}
                </Badge>
              )}
            </Button>
          </div>

          {activeFilterCount > 0 && (
            <Button onClick={handleClearFilters} variant="ghost" className="hidden sm:inline-flex">
              Clear filters
            </Button>
          )}

          <Button
            variant="secondary"
            className="w-full sm:hidden"
            icon={<Icon name="filter" size={16} />}
            onClick={() => setMobileFiltersOpen(true)}
          >
            Date
            {dateFilter !== DEFAULT_LIST_FILTERS.dateFilter && (
              <Badge tone="primary" size="sm" className="ml-1">1</Badge>
            )}
          </Button>
        </div>

        {searching && (
          <p className="text-sm text-text-muted">
            Searching every booking, whatever its status or date. Clear the search to use the filters.
          </p>
        )}
      </div>

      {/* Phone: the date filter sits in a drawer */}
      <Drawer
        open={mobileFiltersOpen}
        onClose={() => setMobileFiltersOpen(false)}
        title="Filter by date"
        side="right"
      >
        <div className="flex flex-col gap-4">
          <Field label="Date">
            <Select
              value={dateFilter}
              onChange={(e) => handleDateFilterChange(e.target.value)}
              options={dateOptions}
              disabled={needsAttention}
            />
          </Field>

          <FormFooter>
            <Button
              variant="secondary"
              onClick={() => { handleClearFilters(); setMobileFiltersOpen(false) }}
            >
              Clear filters
            </Button>
            <Button
              variant="primary"
              onClick={() => setMobileFiltersOpen(false)}
            >
              Done
            </Button>
          </FormFooter>
        </div>
      </Drawer>

      {/* Bookings table. A failed load shows the error above, never an empty list. */}
      {!loadError && (
      <Card padding="none">
        <CardHeader
          title={`Bookings (${totalCount})`}
          action={
            <div className="flex items-center gap-2">
              {loading && <Spinner size="sm" />}
            </div>
          }
        />
        {visibleBookings.length === 0 ? (
          <Empty
            size="sm"
            title={
              searching
                ? 'No bookings match this search'
                : needsAttention
                  ? 'Nothing needs attention'
                  : statusFilter === 'active' && dateFilter === 'all'
                    ? 'No active bookings'
                    : 'No bookings match these filters'
            }
            description={
              searching
                ? 'Try part of a name, email address or phone number.'
                : needsAttention
                  ? 'Every booking is either waiting on the customer or has nothing left to do.'
                  : statusFilter === 'active' && dateFilter === 'all'
                    ? 'Nothing is in draft or confirmed. Choose Completed, Cancelled or All to look back.'
                    : 'Try another status or date.'
            }
          />
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date & Time</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Details</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Contract</TableHead>
                    <TableHead>Financials</TableHead>
                    <TableHead>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleBookings.map((booking) => (
                    <TableRow
                      key={booking.id}
                      className="cursor-pointer"
                      onClick={() => router.push(`/private-bookings/${booking.id}`)}
                    >
                      <TableCell>
                        {booking.is_date_tbd ? (
                          <span className="text-sm font-medium text-warning-fg">To be confirmed</span>
                        ) : (
                          <>
                            <div className="text-ui text-text-strong">{formatDateFull(booking.event_date)}</div>
                            <div className="text-xs text-text-muted">{formatTime12Hour(booking.start_time)}</div>
                          </>
                        )}
                        {!booking.is_date_tbd && booking.days_until_event !== undefined && booking.days_until_event !== null && booking.days_until_event >= 0 && (
                          <div className="text-meta text-text-soft mt-0.5">
                            {booking.days_until_event === 0 ? 'Today' : `${booking.days_until_event} days`}
                          </div>
                        )}
                      </TableCell>

                      <TableCell>
                        <div
                          className="text-ui font-medium"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <CustomerLink
                            customerId={booking.customer_id ?? null}
                            name={booking.customer_name}
                            fallback="Unknown Customer"
                          />
                        </div>
                        {booking.contact_phone && (
                          <div className="text-xs text-text-muted flex items-center gap-1">
                            <Icon name="phone" size={12} />
                            {booking.contact_phone}
                          </div>
                        )}
                      </TableCell>

                      <TableCell>
                        <div className="text-ui text-text flex items-center gap-1">
                          <Icon name="users" size={16} className="text-text-muted" />
                          {booking.guest_count ?? 0} guests
                        </div>
                        {booking.event_type && (
                          <div className="text-meta text-text-muted mt-0.5">{booking.event_type}</div>
                        )}
                      </TableCell>

                      <TableCell>
                        <Badge tone={privateBookingStatusTone(booking.status)} dot>{privateBookingStatusLabel(booking.status)}</Badge>
                        {booking.status === 'draft' && (
                          <div className="mt-1 text-meta text-text-muted">
                            {getHoldExpiryCountdown(booking.hold_expiry) ?? 'Hold expiry not set'}
                          </div>
                        )}
                        {booking.deposit_awaiting_confirmation ? (
                          <div className="mt-1">
                            <Badge tone={privateBookingPaymentTone('deposit_to_be_confirmed')}>Deposit to be confirmed</Badge>
                          </div>
                        ) : booking.deposit_status && booking.deposit_status !== 'Not Required' && (
                          <div className="mt-1">
                            <Badge tone={privateBookingPaymentTone(booking.deposit_status === 'Paid' ? 'deposit_paid' : 'deposit_due')}>
                              Deposit {booking.deposit_status}
                              {!booking.pricing_hidden && booking.deposit_amount != null && ` (${formatCurrency(toNumber(booking.deposit_amount))})`}
                            </Badge>
                          </div>
                        )}
                        <HireAttentionBadges attention={booking.hire_attention ?? null} />
                        <NextStepLine next={booking.next_step ?? null} />
                      </TableCell>

                      <TableCell>
                        <ContractStatus attention={booking.hire_attention ?? null} />
                      </TableCell>

                      <TableCell>
                        {booking.pricing_hidden ? (
                          <div className="text-meta text-text-muted">Prices hidden</div>
                        ) : (
                        <div className="text-ui text-text-strong">
                          {formatCurrency(toNumber(booking.gross_total ?? booking.calculated_total ?? booking.total_amount))}
                        </div>
                        )}
                        {booking.payment_ledger_error && !booking.pricing_hidden && (
                          <div className="text-meta font-medium text-danger" role="note">
                            Invoice link problem: open the booking to check its payments
                          </div>
                        )}
                        {booking.final_payment_date ? (
                          <div className={`text-meta font-medium ${privateBookingPaymentTextClass('paid_in_full')}`}>Fully paid</div>
                        ) : booking.balance_remaining != null && booking.balance_remaining > 0 ? (
                          <div className={`text-meta font-medium ${privateBookingPaymentTextClass('balance_due')}`}>
                            Balance: {formatCurrency(booking.balance_remaining)}
                          </div>
                        ) : null}
                        {booking.deposit_paid_date && (
                          <div className="text-meta text-text-muted">Deposit paid {formatDateFull(booking.deposit_paid_date)}</div>
                        )}
                      </TableCell>

                      <TableCell>
                        <div className="flex items-center gap-2 flex-wrap" onClick={(e) => e.stopPropagation()}>
                          <Link
                            href={`/private-bookings/${booking.id}`}
                            className="text-xs font-medium text-primary hover:underline"
                          >
                            View
                          </Link>

                          {canExtendHold(booking) && permissions.hasEditPermission && (
                            <>
                              {renderExtendHoldSelect(booking.id)}
                              {extendingHoldId === booking.id && <Spinner size="sm" />}
                            </>
                          )}

                          {booking.status === 'confirmed' && (
                            <Button variant="danger" size="sm" onClick={() => handleCancelRequest(booking.id)}>
                              Cancel Booking
                            </Button>
                          )}

                          {permissions.hasDeletePermission && (booking.status === 'draft' || booking.status === 'cancelled') && (
                            <DeleteBookingButton
                              bookingId={booking.id}
                              bookingName={booking.customer_name}
                              status={booking.status}
                              eventDate={booking.event_date}
                              deleteAction={async (formData) => {
                                const id = formData.get('bookingId') as string
                                await handleDeleteBooking(id)
                              }}
                            />
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* Mobile card layout */}
            <div className="block md:hidden divide-y divide-border">
              {visibleBookings.map((booking) => (
                <div
                  key={booking.id}
                  className="p-4 cursor-pointer hover:bg-surface-hover transition-colors"
                  onClick={() => router.push(`/private-bookings/${booking.id}`)}
                >
                  <div className="flex justify-between items-start mb-3">
                    <div className="flex-1 min-w-0 mr-2">
                      <div
                        className="font-medium truncate"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <CustomerLink
                          customerId={booking.customer_id ?? null}
                          name={booking.customer_name}
                          fallback="Unknown Customer"
                        />
                      </div>
                      {booking.is_date_tbd ? (
                        <div className="text-sm text-warning-fg">Date to be confirmed</div>
                      ) : (
                        <>
                          <div className="text-sm text-text-muted">{formatDateFull(booking.event_date)}</div>
                          <div className="text-sm text-text-muted">{formatTime12Hour(booking.start_time)}</div>
                        </>
                      )}
                      {!booking.is_date_tbd && booking.days_until_event !== undefined && booking.days_until_event !== null && booking.days_until_event >= 0 && (
                        <div className="text-xs text-text-soft mt-1">
                          {booking.days_until_event === 0 ? 'Today' : `${booking.days_until_event} days`}
                        </div>
                      )}
                      {booking.status === 'draft' && (
                        <div className="text-xs text-text-muted mt-1">
                          {getHoldExpiryCountdown(booking.hold_expiry) ?? 'Hold expiry not set'}
                        </div>
                      )}
                    </div>
                    <Badge tone={privateBookingStatusTone(booking.status)} dot>{privateBookingStatusLabel(booking.status)}</Badge>
                  </div>

                  {booking.contact_phone && (
                    <div className="text-sm text-text-muted mb-2 flex items-center gap-1">
                      <Icon name="phone" size={12} />
                      {booking.contact_phone}
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 text-sm mb-3">
                    <div className="text-text-muted">
                      <div className="flex items-center gap-1">
                        <Icon name="users" size={16} />
                        <span>{booking.guest_count ?? 0} guests</span>
                      </div>
                      {booking.event_type && (
                        <div className="text-xs text-text-muted mt-1">{booking.event_type}</div>
                      )}
                    </div>
                    <div className="text-right">
                      {booking.pricing_hidden ? (
                        <span className="text-xs text-text-muted">Prices hidden</span>
                      ) : (
                      <span className="font-medium text-text-strong">
                        {formatCurrency(toNumber(booking.gross_total ?? booking.calculated_total ?? booking.total_amount))}
                      </span>
                      )}
                      {booking.payment_ledger_error && !booking.pricing_hidden && (
                        <div className="text-xs font-medium text-danger" role="note">
                          Invoice link problem: open the booking to check its payments
                        </div>
                      )}
                      {booking.final_payment_date ? (
                        <div className={`text-xs font-medium ${privateBookingPaymentTextClass('paid_in_full')}`}>Fully paid</div>
                      ) : booking.balance_remaining != null && booking.balance_remaining > 0 ? (
                        <div className={`text-xs font-medium ${privateBookingPaymentTextClass('balance_due')}`}>
                          Balance: {formatCurrency(booking.balance_remaining)}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {booking.deposit_awaiting_confirmation ? (
                    <div className="mb-3">
                      <Badge tone={privateBookingPaymentTone('deposit_to_be_confirmed')}>Deposit to be confirmed</Badge>
                    </div>
                  ) : booking.deposit_status && booking.deposit_status !== 'Not Required' && (
                    <div className="mb-3">
                      <Badge tone={privateBookingPaymentTone(booking.deposit_status === 'Paid' ? 'deposit_paid' : 'deposit_due')}>
                        Deposit {booking.deposit_status}
                        {!booking.pricing_hidden && booking.deposit_amount != null && ` (${formatCurrency(toNumber(booking.deposit_amount))})`}
                      </Badge>
                    </div>
                  )}
                  <HireAttentionBadges attention={booking.hire_attention ?? null} className="mb-3" includeContract />
                  <NextStepLine next={booking.next_step ?? null} className="mb-3" />

                  <div className="flex justify-end items-center gap-2 pt-2 border-t border-border flex-wrap" onClick={(e) => e.stopPropagation()}>
                    <Link
                      href={`/private-bookings/${booking.id}`}
                      className="inline-flex min-h-touch md:min-h-0 items-center text-sm font-medium text-primary hover:underline px-3 py-1"
                    >
                      View Details
                    </Link>
                    {canExtendHold(booking) && permissions.hasEditPermission && (
                      <div className="flex items-center gap-1">
                        {renderExtendHoldSelect(booking.id)}
                        {extendingHoldId === booking.id && <Spinner size="sm" />}
                      </div>
                    )}
                    {permissions.hasDeletePermission && (booking.status === 'draft' || booking.status === 'cancelled') && (
                      <DeleteBookingButton
                        bookingId={booking.id}
                        bookingName={booking.customer_name}
                        status={booking.status}
                        eventDate={booking.event_date}
                        deleteAction={async (formData) => {
                          const id = formData.get('bookingId') as string
                          await handleDeleteBooking(id)
                        }}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>

            {totalPages > 1 && (
              <TablePagination
                page={currentPage}
                totalPages={totalPages}
                pageSize={effectivePageSize}
                totalItems={totalCount}
                onPageChange={(page) => fetchWithState({ page })}
              />
            )}
          </>
        )}
      </Card>
      )}

    </PageLayout>
  )
}
