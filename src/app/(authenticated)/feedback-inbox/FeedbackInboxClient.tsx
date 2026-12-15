'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardFooter,
  Empty,
  PageLayout,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  toast,
} from '@/ds'
import { Icon } from '@/ds/icons'
import { StarRating } from '@/components/features/feedback/StarRating'
import {
  getReviewFeedbackList,
  updateReviewFeedbackStatus,
  type ReviewFeedbackItem,
} from '@/app/actions/feedback'
import { formatDateInLondon } from '@/lib/dateUtils'
import { describeFeedbackVisit } from '@/lib/feedback/visit-format'
import {
  FEEDBACK_STATUS_LABEL,
  FEEDBACK_STATUS_OPTIONS,
  FEEDBACK_STATUS_TONE,
  type FeedbackStatus,
} from './_shared/status-ui'

interface Props {
  initialItems: ReviewFeedbackItem[]
  initialHasMore: boolean
  initialNewCount: number
  canManage: boolean
  loadError?: string | null
}

const LINK_FOCUS = 'rounded-sm focus-visible:outline-hidden focus-visible:shadow-ring'

/** The guest's rating as read-only staff stars, with the figure beside them. */
function RatingDisplay({ rating }: { rating: number }): React.JSX.Element {
  const clamped = Math.max(0, Math.min(5, Math.round(rating)))
  return (
    <span className="inline-flex items-center gap-1" title={`${clamped}/5`}>
      <StarRating value={clamped} tone="staff" />
      <span aria-hidden="true" className="font-mono text-xs text-text-muted">{clamped}/5</span>
    </span>
  )
}

/** When the guest visited, how many and where they sat, so feedback reaches the right shift. */
function VisitCell({ item }: { item: ReviewFeedbackItem }): React.JSX.Element {
  if (!item.visit) return <span className="text-xs text-text-soft">Not known</span>
  const { when, detail } = describeFeedbackVisit(item.visit)
  const booker = item.booker
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      <span className="font-medium text-text">{when}</span>
      <span className="text-text-muted">{detail}</span>
      {!item.visit.certain && <span className="text-text-soft">Likely booking, matched by time</span>}
      {booker && (
        <div className="mt-1 flex flex-col gap-0.5">
          <span className="text-text-muted">
            Booked by <span className="font-medium text-text">{booker.name ?? 'name not recorded'}</span>
          </span>
          {booker.mobile && (
            <a href={`tel:${booker.mobile}`} className={`text-text-muted hover:text-text ${LINK_FOCUS}`}>
              {booker.mobile}
            </a>
          )}
          {booker.email && (
            <a href={`mailto:${booker.email}`} className={`break-all text-primary hover:underline ${LINK_FOCUS}`}>
              {booker.email}
            </a>
          )}
        </div>
      )}
    </div>
  )
}

function ContactCell({ item }: { item: ReviewFeedbackItem }) {
  if (!item.contactConsent) {
    return <span className="text-xs text-text-soft">No contact details</span>
  }

  const hasAny = item.customerName || item.customerEmail || item.customerPhone
  if (!hasAny) {
    return <span className="text-xs text-text-soft">No contact details</span>
  }

  return (
    <div className="flex flex-col gap-0.5 text-xs">
      {item.customerName && <span className="font-medium text-text">{item.customerName}</span>}
      {item.customerEmail && (
        <a href={`mailto:${item.customerEmail}`} className={`text-primary hover:underline ${LINK_FOCUS}`}>
          {item.customerEmail}
        </a>
      )}
      {item.customerPhone && (
        <a href={`tel:${item.customerPhone}`} className={`text-text-muted hover:text-text ${LINK_FOCUS}`}>
          {item.customerPhone}
        </a>
      )}
    </div>
  )
}

interface RowProps {
  item: ReviewFeedbackItem
  canManage: boolean
  onUpdated: (id: string, status: FeedbackStatus, staffNotes: string | null) => void
}

/**
 * Shared status/notes controls, used by both the desktop table row and the
 * mobile card so the interactive behaviour stays identical across layouts.
 */
function FeedbackControls({ item, canManage, onUpdated }: RowProps) {
  const [status, setStatus] = useState<FeedbackStatus>(item.status)
  const [noteDraft, setNoteDraft] = useState('')
  const [savingStatus, setSavingStatus] = useState(false)
  const [savingNotes, setSavingNotes] = useState(false)

  async function persist(nextStatus: FeedbackStatus, note: string | undefined, kind: 'status' | 'notes') {
    if (kind === 'status') setSavingStatus(true)
    else setSavingNotes(true)
    try {
      const result = await updateReviewFeedbackStatus({
        id: item.id,
        status: nextStatus,
        ...(note ? { staffNotes: note } : {}),
      })
      if ('error' in result) {
        toast.error(result.error || 'Failed to update feedback')
        return false
      }
      toast.success(kind === 'status' ? 'Status updated' : 'Note added')
      onUpdated(item.id, result.data.status, result.data.staffNotes)
      if (kind === 'notes') setNoteDraft('')
      return true
    } catch {
      toast.error('Failed to update feedback')
      return false
    } finally {
      if (kind === 'status') setSavingStatus(false)
      else setSavingNotes(false)
    }
  }

  async function handleStatusChange(event: React.ChangeEvent<HTMLSelectElement>) {
    const nextStatus = event.target.value as FeedbackStatus
    const previous = status
    setStatus(nextStatus)
    const ok = await persist(nextStatus, undefined, 'status')
    if (!ok) setStatus(previous)
  }

  if (!canManage) {
    return (
      <div className="flex flex-col gap-1">
        <Badge tone={FEEDBACK_STATUS_TONE[item.status]}>{FEEDBACK_STATUS_LABEL[item.status]}</Badge>
        {item.staffNotes && (
          <p className="whitespace-pre-line break-words text-xs text-text-muted [overflow-wrap:anywhere]">
            {item.staffNotes}
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <Select
        label="Status"
        value={status}
        onChange={handleStatusChange}
        disabled={savingStatus}
        options={FEEDBACK_STATUS_OPTIONS}
        aria-label={`Status for feedback from ${formatDateInLondon(item.createdAt, { day: '2-digit', month: 'short', year: 'numeric' })}`}
      />
      <div className="flex flex-col gap-1">
        {item.staffNotes && (
          <p className="whitespace-pre-line break-words text-xs text-text-muted [overflow-wrap:anywhere]">
            {item.staffNotes}
          </p>
        )}
        <Textarea
          label="Add a note"
          value={noteDraft}
          onChange={(event) => setNoteDraft(event.target.value)}
          rows={2}
          placeholder="Add a note..."
          disabled={savingNotes}
          aria-label="Add a note"
        />
        <div className="flex justify-end">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={savingNotes}
            disabled={savingNotes || !noteDraft.trim()}
            onClick={() => persist(status, noteDraft.trim(), 'notes')}
          >
            Add Note
          </Button>
        </div>
      </div>
    </div>
  )
}

function FeedbackRow({ item, canManage, onUpdated }: RowProps) {
  return (
    <TableRow>
      <TableCell className="py-2 align-top text-xs text-text-muted whitespace-nowrap">
        {formatDateInLondon(item.createdAt, { day: '2-digit', month: 'short', year: 'numeric' })}
      </TableCell>
      <TableCell className="py-2 align-top whitespace-nowrap">
        <RatingDisplay rating={item.rating} />
      </TableCell>
      <TableCell className="py-2 align-top whitespace-normal">
        <VisitCell item={item} />
      </TableCell>
      <TableCell className="max-w-xs py-2 align-top whitespace-normal break-words text-text">
        {item.comments ? (
          <span className="text-ui [overflow-wrap:anywhere]">{item.comments}</span>
        ) : (
          <span className="text-xs text-text-soft">No comment</span>
        )}
      </TableCell>
      <TableCell className="py-2 align-top whitespace-normal">
        <ContactCell item={item} />
      </TableCell>
      <TableCell className="py-2 align-top">
        <FeedbackControls item={item} canManage={canManage} onUpdated={onUpdated} />
      </TableCell>
    </TableRow>
  )
}

/** Mobile layout: one stacked card per feedback item. */
function FeedbackCard({ item, canManage, onUpdated }: RowProps) {
  return (
    <div className="space-y-3 py-4 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-2">
        <RatingDisplay rating={item.rating} />
        <span className="whitespace-nowrap text-xs text-text-muted">
          {formatDateInLondon(item.createdAt, { day: '2-digit', month: 'short', year: 'numeric' })}
        </span>
      </div>
      {item.comments ? (
        <p className="break-words text-ui text-text [overflow-wrap:anywhere]">{item.comments}</p>
      ) : (
        <p className="text-xs text-text-soft">No comment</p>
      )}
      <div>
        <p className="mb-1 text-meta font-medium uppercase tracking-wider text-text-muted">Visit</p>
        <VisitCell item={item} />
      </div>
      <div>
        <p className="mb-1 text-meta font-medium uppercase tracking-wider text-text-muted">Contact</p>
        <ContactCell item={item} />
      </div>
      <div className="border-t border-border pt-3">
        <FeedbackControls item={item} canManage={canManage} onUpdated={onUpdated} />
      </div>
    </div>
  )
}

export function FeedbackInboxClient({
  initialItems,
  initialHasMore,
  initialNewCount,
  canManage,
  loadError,
}: Props): React.JSX.Element {
  const router = useRouter()
  const [items, setItems] = useState<ReviewFeedbackItem[]>(initialItems)
  const [hasMore, setHasMore] = useState(initialHasMore)
  const [newCount, setNewCount] = useState(initialNewCount)
  const [showResolved, setShowResolved] = useState(false)
  const [loadingList, setLoadingList] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  // The first load's failure. A later successful reload clears it; until then the list stays
  // hidden, so a failed load never reads as "no feedback".
  const [listError, setListError] = useState<string | null>(loadError ?? null)

  function handleUpdated(id: string, status: FeedbackStatus, staffNotes: string | null) {
    // Keep the local "new" count in step with status transitions.
    const previous = items.find((item) => item.id === id)
    if (previous) {
      if (previous.status === 'new' && status !== 'new') {
        setNewCount((count) => Math.max(0, count - 1))
      } else if (previous.status !== 'new' && status === 'new') {
        setNewCount((count) => count + 1)
      }
    }
    setItems((current) =>
      current.map((item) => (item.id === id ? { ...item, status, staffNotes } : item)),
    )
    // Keep server-rendered data in sync for a future full refresh.
    router.refresh()
  }

  async function toggleResolved() {
    const next = !showResolved
    setLoadingList(true)
    try {
      const result = await getReviewFeedbackList({ includeResolved: next, offset: 0 })
      if ('error' in result) {
        toast.error(result.error || 'Failed to load feedback')
        return
      }
      setShowResolved(next)
      setListError(null)
      setItems(result.data.items)
      setHasMore(result.data.hasMore)
      setNewCount(result.data.newCount)
    } catch {
      toast.error('Failed to load feedback')
    } finally {
      setLoadingList(false)
    }
  }

  async function loadMore() {
    setLoadingMore(true)
    try {
      const result = await getReviewFeedbackList({
        includeResolved: showResolved,
        offset: items.length,
      })
      if ('error' in result) {
        toast.error(result.error || 'Failed to load more feedback')
        return
      }
      setItems((current) => {
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...result.data.items.filter((item) => !seen.has(item.id))]
      })
      setHasMore(result.data.hasMore)
      setNewCount(result.data.newCount)
    } catch {
      toast.error('Failed to load more feedback')
    } finally {
      setLoadingMore(false)
    }
  }

  const emptyState = (
    <Empty
      size="sm"
      icon={<Icon name="message" />}
      title={showResolved ? 'No feedback yet' : 'No open feedback'}
      description={
        showResolved
          ? 'Guest feedback submitted through the review funnel will appear here.'
          : 'Resolved and dismissed items are hidden: use "Show Resolved" to see them.'
      }
    />
  )

  return (
    <PageLayout title="Feedback" subtitle="Guest review feedback that needs following up">
      {/* The filter sits directly above the list it filters, never in the header. */}
      <div className="flex flex-wrap items-end gap-3">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={toggleResolved}
          loading={loadingList}
          disabled={loadingList}
          aria-pressed={showResolved}
        >
          {showResolved ? 'Hide Resolved' : 'Show Resolved'}
        </Button>
        <Badge tone={FEEDBACK_STATUS_TONE.new}>{newCount} new</Badge>
      </div>

      {listError && <Alert tone="danger">{listError}</Alert>}

      {!listError && (
        <Card>
          {/* Desktop: full table */}
          <div className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[9%]">Received</TableHead>
                  <TableHead className="w-[12%]">Rating</TableHead>
                  <TableHead className="w-[17%]">Visit</TableHead>
                  <TableHead className="w-[24%]">Comments</TableHead>
                  <TableHead className="w-[14%]">Contact</TableHead>
                  <TableHead className="w-[24%]">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="whitespace-normal">
                      {emptyState}
                    </TableCell>
                  </TableRow>
                ) : (
                  items.map((item) => (
                    <FeedbackRow
                      key={item.id}
                      item={item}
                      canManage={canManage}
                      onUpdated={handleUpdated}
                    />
                  ))
                )}
              </TableBody>
            </Table>
          </div>

          {/* Mobile: stacked cards */}
          <CardBody className="md:hidden">
            {items.length === 0 ? (
              emptyState
            ) : (
              <div className="divide-y divide-border">
                {items.map((item) => (
                  <FeedbackCard
                    key={item.id}
                    item={item}
                    canManage={canManage}
                    onUpdated={handleUpdated}
                  />
                ))}
              </div>
            )}
          </CardBody>

          {hasMore && (
            // Appends the next batch to the list, so it stays a "Load More" button, not a pager.
            <CardFooter className="flex justify-center">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={loadMore}
                loading={loadingMore}
                disabled={loadingMore}
              >
                Load More
              </Button>
            </CardFooter>
          )}
        </Card>
      )}
    </PageLayout>
  )
}
