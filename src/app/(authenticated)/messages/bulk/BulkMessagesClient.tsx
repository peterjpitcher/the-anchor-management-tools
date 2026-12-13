'use client'

import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { PageLayout, Icon } from '@/ds'
import { Card, CardBody, CardHeader, Fieldset, FormFooter } from '@/ds'
import { Button } from '@/ds'
import { Input } from '@/ds'
import { Select } from '@/ds'
import { Textarea } from '@/ds'
import { DataTable, Column } from '@/ds'
import { TablePagination } from '@/ds'
import { Badge } from '@/ds'
import { Alert } from '@/ds'
import { toast } from '@/ds'
import { ConfirmDialog } from '@/ds'
import { fetchBulkRecipients, sendBulkMessages } from '@/app/actions/bulk-messages'
import { evaluateSmsQuietHours } from '@/lib/sms/quiet-hours'
import { formatDateInLondon } from '@/lib/dateUtils'
import type { BulkRecipientFilters, BulkRecipient } from '@/types/bulk-messages'
import type { EventCategory } from '@/types/event-categories'

// --- Constants ---

const DEBOUNCE_MS = 300
const SMS_SEGMENT_LENGTH = 160
const SMS_SEGMENT_LENGTH_UNICODE = 70
const EMPTY_INITIAL_CUSTOMER_IDS: string[] = []
const RECIPIENT_PAGE_SIZE = 50

interface EventOption {
  id: string
  name: string
  date: string
}

interface BulkMessagesClientProps {
  events: EventOption[]
  categories: EventCategory[]
  initialCustomerIds?: string[]
}

// --- Helpers ---

function countSmsSegments(text: string): { chars: number; segments: number; isUnicode: boolean } {
  const chars = text.length
  if (chars === 0) return { chars: 0, segments: 0, isUnicode: false }
  // Check for non-GSM characters (simplified unicode check)
  const isUnicode = /[^\x00-\x7F\u00A0\u00A3\u00A4\u00A5\u00A7\u00BF\u00C4-\u00C6\u00C9\u00D1\u00D6\u00D8\u00DC\u00DF\u00E0\u00E4-\u00E9\u00EC\u00F1\u00F2\u00F6\u00F8\u00F9\u00FC]/.test(text)
  const limit = isUnicode ? SMS_SEGMENT_LENGTH_UNICODE : SMS_SEGMENT_LENGTH
  const segments = Math.ceil(chars / limit)
  return { chars, segments, isUnicode }
}

function applyPersonalisation(template: string, recipient: BulkRecipient): string {
  const firstName = recipient.first_name || 'there'
  const lastName = recipient.last_name || ''
  return template
    .replace(/\{\{first_name\}\}/g, firstName)
    .replace(/\{\{last_name\}\}/g, lastName)
}

// --- Component ---

export default function BulkMessagesClient({
  events,
  categories,
  initialCustomerIds = EMPTY_INITIAL_CUSTOMER_IDS,
}: BulkMessagesClientProps) {
  // Filter state
  const [eventId, setEventId] = useState('')
  const [bookingStatus, setBookingStatus] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [createdAfter, setCreatedAfter] = useState('')
  const [createdBefore, setCreatedBefore] = useState('')
  const [search, setSearch] = useState('')

  // Recipients state
  const [recipients, setRecipients] = useState<BulkRecipient[]>([])
  const [recipientTotal, setRecipientTotal] = useState(0)
  const [recipientPage, setRecipientPage] = useState(1)
  const [selectedKeys, setSelectedKeys] = useState<Set<string | number>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A failed recipient read leaves the list empty. It must not also show "No recipients found"
  // under the error, which reads as an empty audience, so the table is held back until a read
  // succeeds. `error` alone cannot say this: send failures use it too.
  const [loadFailed, setLoadFailed] = useState(false)

  // Compose state
  const [message, setMessage] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Send state
  const [sending, setSending] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)

  // Request cancellation via counter
  const requestCounterRef = useRef(0)
  const initialSelectionAppliedRef = useRef(false)

  // Debounce timer
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Quiet hours check
  const quietHoursEval = useMemo(() => evaluateSmsQuietHours(), [])
  const initialCustomerIdSet = useMemo(
    () => new Set(initialCustomerIds.filter((id) => id.length > 0)),
    [initialCustomerIds]
  )

  // Build filters object
  const buildFilters = useCallback((): BulkRecipientFilters => {
    return {
      eventId: eventId || undefined,
      bookingStatus: (bookingStatus as 'with_bookings' | 'without_bookings') || undefined,
      categoryId: categoryId || undefined,
      createdAfter: createdAfter || undefined,
      createdBefore: createdBefore || undefined,
      search: search.trim() || undefined,
    }
  }, [eventId, bookingStatus, categoryId, createdAfter, createdBefore, search])

  // Fetch recipients
  const loadRecipients = useCallback(async (requestedPage = 1) => {
    const currentRequest = ++requestCounterRef.current
    setLoading(true)
    setError(null)
    // Deliberately does NOT clear the selection. Clearing here wiped the
    // selection on every page change, and because select-all only covers the
    // rows on screen, a bulk send could never reach more than one page of
    // recipients. Filter changes reset it separately, below.

    const filters = {
      ...buildFilters(),
      page: requestedPage,
      pageSize: RECIPIENT_PAGE_SIZE,
    }
    let result: Awaited<ReturnType<typeof fetchBulkRecipients>>
    try {
      result = await fetchBulkRecipients(filters)
    } catch {
      if (currentRequest !== requestCounterRef.current) return
      setError('Could not load recipients. Refresh the page to try again.')
      setLoadFailed(true)
      setRecipients([])
      setRecipientTotal(0)
      setLoading(false)
      return
    }

    // Only update state if this is still the latest request
    if (currentRequest !== requestCounterRef.current) return

    if ('error' in result) {
      setError(result.error)
      setLoadFailed(true)
      setRecipients([])
      setRecipientTotal(0)
    } else {
      setLoadFailed(false)
      setRecipients(result.data)
      setRecipientTotal(result.total)
      setRecipientPage(result.page)
    }
    setLoading(false)
  }, [buildFilters])

  // Debounced fetch on filter changes
  useEffect(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
    }
    debounceTimerRef.current = setTimeout(() => {
      // A filter change means a different audience, so the previous selection
      // is no longer meaningful. Paginating within one filter set keeps it.
      setSelectedKeys(new Set())
      loadRecipients(1)
    }, DEBOUNCE_MS)
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
    }
  }, [loadRecipients])

  useEffect(() => {
    if (
      initialSelectionAppliedRef.current ||
      initialCustomerIdSet.size === 0 ||
      recipients.length === 0
    ) {
      return
    }

    const matchingIds = recipients
      .filter((recipient) => initialCustomerIdSet.has(recipient.id))
      .map((recipient) => recipient.id)

    if (matchingIds.length > 0) {
      setSelectedKeys(new Set(matchingIds))
      toast.info(`${matchingIds.length} of ${initialCustomerIdSet.size} eligible customers selected`)
    } else {
      toast.error('Selected customers are not eligible for bulk SMS')
    }

    initialSelectionAppliedRef.current = true
  }, [initialCustomerIdSet, recipients])

  // Insert personalisation variable at cursor
  const insertVariable = (variable: string) => {
    const textarea = textareaRef.current
    if (!textarea) {
      setMessage((prev) => prev + variable)
      return
    }
    const start = textarea.selectionStart
    const end = textarea.selectionEnd
    const before = message.slice(0, start)
    const after = message.slice(end)
    const newMessage = before + variable + after
    setMessage(newMessage)
    // Restore cursor position after variable
    requestAnimationFrame(() => {
      textarea.focus()
      const newPos = start + variable.length
      textarea.setSelectionRange(newPos, newPos)
    })
  }

  // Handle send
  const handleSend = async () => {
    const selectedIds = Array.from(selectedKeys) as string[]
    const trimmedMessage = message.trim()
    if (selectedIds.length === 0 || !trimmedMessage) return

    setSending(true)
    setShowConfirm(false)

    const result = await sendBulkMessages(
      selectedIds,
      trimmedMessage,
      eventId || undefined,
      categoryId || undefined
    )

    setSending(false)

    if (!result.success) {
      toast.error(result.error || 'Failed to send messages')
      return
    }

    if (result.logFailure) {
      // Messages may already have gone out but could not be logged, so a retry
      // risks sending twice. This must not read as an ordinary success.
      setError(
        result.message ??
          'Bulk SMS aborted after sends may have occurred, and outbound logging failed. Do not retry. Please refresh and contact engineering.'
      )
      toast.error('Send aborted, do not retry. See the message above.')
      return
    }

    const failed = result.failed ?? 0

    if (result.queued) {
      toast.info(`${result.sent} messages queued for delivery`)
    } else if (failed > 0) {
      toast.error(`${result.sent} sent, ${failed} failed`)
      setError(
        `${failed} of ${(result.sent ?? 0) + failed} messages could not be sent.` +
          (result.errors?.length
            ? ` First failure: ${result.errors[0].error}`
            : '')
      )
    } else {
      toast.success(`${result.sent} messages sent successfully`)
    }

    // Reset compose state
    setMessage('')
    setSelectedKeys(new Set())
  }

  // SMS segment info
  const smsInfo = countSmsSegments(message)
  const recipientTotalPages = Math.max(1, Math.ceil(recipientTotal / RECIPIENT_PAGE_SIZE))

  // Columns
  const columns: Column<BulkRecipient>[] = useMemo(
    () => [
      {
        key: 'name',
        header: 'Name',
        cell: (row) => (
          <span className="font-medium text-text">
            {row.first_name} {row.last_name}
          </span>
        ),
        sortable: true,
        sortFn: (a, b) => {
          const aName = `${a.first_name} ${a.last_name}`.toLowerCase()
          const bName = `${b.first_name} ${b.last_name}`.toLowerCase()
          return aName.localeCompare(bName)
        },
      },
      {
        key: 'mobile_number',
        header: 'Mobile',
        cell: (row) => (
          <span className="text-text-muted text-sm">{row.mobile_number}</span>
        ),
        hideOnMobile: true,
      },
      {
        key: 'last_booking_date',
        header: 'Last Booking',
        cell: (row) =>
          row.last_booking_date ? (
            <span className="text-text-muted text-sm">
              {formatDateInLondon(row.last_booking_date, {
                day: 'numeric',
                month: 'short',
                year: 'numeric',
              })}
            </span>
          ) : (
            <span className="text-text-soft text-sm">Never</span>
          ),
        sortable: true,
        sortFn: (a, b) => {
          if (!a.last_booking_date && !b.last_booking_date) return 0
          if (!a.last_booking_date) return 1
          if (!b.last_booking_date) return -1
          return a.last_booking_date.localeCompare(b.last_booking_date)
        },
      },
    ],
    []
  )

  // Preview message with first selected recipient
  const previewRecipient = useMemo(() => {
    if (selectedKeys.size === 0) return null
    const firstKey = selectedKeys.values().next().value
    return recipients.find((r) => r.id === firstKey) || null
  }, [selectedKeys, recipients])

  const previewMessage = previewRecipient
    ? applyPersonalisation(message, previewRecipient)
    : message

  const trimmedMessage = message.trim()
  const canSend = selectedKeys.size > 0 && trimmedMessage.length > 0 && !sending

  return (
    <PageLayout
      title="Bulk Messages"
      subtitle="Send SMS messages to multiple customers"
      backButton={{ label: 'Back to Messages', href: '/messages' }}
    >
      {/* Quiet hours warning */}
      {quietHoursEval.inQuietHours && (
        <Alert tone="warning" title="SMS Quiet Hours Active">
          Messages sent now will be queued and delivered after{' '}
          {formatDateInLondon(quietHoursEval.nextAllowedSendAt, {
            hour: 'numeric',
            minute: 'numeric',
            timeZoneName: 'short',
          })}
          . Quiet hours are 9 PM to 9 AM London time.
        </Alert>
      )}

      {/* Filter Panel */}
      <Card>
        <CardHeader title="Filters" />
        <CardBody className="space-y-4">
          <p className="text-sm text-text-muted">
            Bulk Messages is for marketing, so it only lists customers who have agreed to marketing texts. To text
            everyone booked into an event about that event, use Text Bookers on the event&apos;s attendee list.
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Select
              id="filter-event"
              label="Event"
              value={eventId}
              onChange={(e) => setEventId(e.target.value)}
              placeholder="All events"
            >
              <option value="">All events</option>
              {events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name} ({formatDateInLondon(event.date, { day: 'numeric', month: 'short', year: 'numeric' })})
                </option>
              ))}
            </Select>

            <Select
              id="filter-booking-status"
              label="Booking Status"
              value={bookingStatus}
              onChange={(e) => setBookingStatus(e.target.value)}
              placeholder="Any status"
            >
              <option value="">Any status</option>
              <option value="with_bookings">With bookings</option>
              <option value="without_bookings">Without bookings</option>
            </Select>

            <Select
              id="filter-category"
              label="Category"
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              placeholder="All categories"
            >
              <option value="">All categories</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </Select>

            <Input
              id="filter-created-after"
              label="Created After"
              type="date"
              value={createdAfter}
              onChange={(e) => setCreatedAfter(e.target.value)}
            />

            <Input
              id="filter-created-before"
              label="Created Before"
              type="date"
              value={createdBefore}
              onChange={(e) => setCreatedBefore(e.target.value)}
            />
          </div>

          <Input
            id="filter-search"
            label="Search"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name or mobile number..."
            leftIcon={<Icon name="search" size={16} />}
          />
        </CardBody>
      </Card>

      {/* Recipients List */}
      <Card>
        <CardHeader
          title="Recipients"
          action={
            <div className="flex items-center gap-2">
              <Badge tone="info" size="sm">
                {loading ? '…' : `${recipients.length} of ${recipientTotal}`}
              </Badge>
              {selectedKeys.size > 0 && (
                <Badge tone="success" size="sm">
                  {selectedKeys.size} selected
                </Badge>
              )}
            </div>
          }
        />
        {error && (
          <CardBody>
            <Alert tone="danger" title="Error loading recipients">
              {error}
              {loadFailed && (
                <div className="mt-3">
                  <Button variant="secondary" size="sm" onClick={() => void loadRecipients(recipientPage)}>
                    Try Again
                  </Button>
                </div>
              )}
            </Alert>
          </CardBody>
        )}

        {loadFailed && !loading ? null : (
          <DataTable<BulkRecipient>
            data={recipients}
            columns={columns}
            getRowKey={(row) => row.id}
            loading={loading}
            selectable
            selectedKeys={selectedKeys}
            onSelectionChange={setSelectedKeys}
            emptyMessage="No recipients match these filters"
            emptyDescription="Change the filters to find customers."
            size="sm"
            bordered={false}
            className="max-shell:p-4"
          />
        )}
        {recipientTotal > RECIPIENT_PAGE_SIZE && (
          <TablePagination
            page={recipientPage}
            totalPages={recipientTotalPages}
            totalItems={recipientTotal}
            pageSize={RECIPIENT_PAGE_SIZE}
            onPageChange={(nextPage) => {
              void loadRecipients(nextPage)
            }}
          />
        )}
      </Card>

      {/* Compose Panel */}
      <Card>
        <CardHeader title="Compose Message" />
        <CardBody className="space-y-4">
          {/* Personalisation variables: one question ("which variable?"), so one Fieldset. */}
          <Fieldset legend="Insert Variable">
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="xs"
                onClick={() => insertVariable('{{first_name}}')}
              >
                {'{{first_name}}'}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => insertVariable('{{last_name}}')}
              >
                {'{{last_name}}'}
              </Button>
            </div>
          </Fieldset>

          <div>
            {/* Message textarea */}
            <Textarea
              ref={textareaRef}
              label="Message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Type your message here..."
              rows={4}
              autoResize
              minRows={3}
              maxRows={8}
            />

            {/* Character / segment counter */}
            <div className="mt-2 flex items-center gap-3 text-sm text-text-muted">
              <span>
                {smsInfo.chars} characters
              </span>
              <span>
                {smsInfo.segments} SMS segment{smsInfo.segments !== 1 ? 's' : ''}
              </span>
              {smsInfo.isUnicode && (
                <Badge tone="warning" size="sm">
                  Unicode
                </Badge>
              )}
            </div>
          </div>

          {/* Preview */}
          {trimmedMessage && previewRecipient && (
            <Card variant="secondary" padding="sm">
              <p className="text-xs font-medium text-text-muted mb-1">
                Preview (for {previewRecipient.first_name} {previewRecipient.last_name}):
              </p>
              <p className="text-sm text-text whitespace-pre-wrap">{previewMessage}</p>
            </Card>
          )}

          {/* Send controls */}
          <FormFooter
            start={
              selectedKeys.size > 0
                ? `${selectedKeys.size} recipient${selectedKeys.size !== 1 ? 's' : ''} selected`
                : 'Select recipients above to send'
            }
          >
            <Button
              variant="primary"
              leftIcon={<Icon name="send" size={16} />}
              onClick={() => setShowConfirm(true)}
              disabled={!canSend}
              loading={sending}
            >
              {`Send to ${selectedKeys.size} Recipient${selectedKeys.size !== 1 ? 's' : ''}`}
            </Button>
          </FormFooter>
        </CardBody>
      </Card>

      {/* Confirm dialog */}
      <ConfirmDialog
        open={showConfirm}
        onClose={() => setShowConfirm(false)}
        onConfirm={handleSend}
        title="Send Bulk SMS"
        message={
          <div className="space-y-2">
            <p>
              Are you sure you want to send this message to{' '}
              <strong>{selectedKeys.size}</strong> recipient
              {selectedKeys.size !== 1 ? 's' : ''}?
            </p>
            {quietHoursEval.inQuietHours && (
              <p className="text-warning-fg">
                Note: Messages will be queued until quiet hours end.
              </p>
            )}
          </div>
        }
        tone="primary"
        confirmLabel="Send Messages"
      />
    </PageLayout>
  )
}
