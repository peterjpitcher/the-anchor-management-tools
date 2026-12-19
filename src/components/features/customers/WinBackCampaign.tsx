'use client'

/**
 * WinBackCampaign
 *
 * Collapsible card that lets managers send a targeted bulk SMS to customers
 * who haven't booked in a chosen number of months.
 *
 * Workflow:
 *  1. Manager picks an inactivity threshold (3 / 6 / 12 months).
 *  2. Manager types a message (max 160 characters, the server's limit).
 *  3. "Preview" dry-run shows how many eligible customers will be reached.
 *  4. "Send Campaign" is enabled only once a preview has run for the message and
 *     threshold on screen; it confirms (danger, with the count) then dispatches.
 */

import { useState, useTransition } from 'react'
import { Alert, Badge, Button, Card, CardBody, CardHeader, ConfirmDialog, FormFooter, Select, Textarea, toast } from '@/ds'
import { sendWinBackCampaign } from '@/app/actions/customers'
import { countSmsSegments } from '@/lib/sms/gsm7'

const INACTIVE_OPTIONS = [
  { value: '3', label: '3 months' },
  { value: '6', label: '6 months' },
  { value: '12', label: '12 months' },
]

/** The server refuses a trimmed message longer than this. */
const MAX_CHARS = 160

/** The preview the Send button is allowed to act on: the exact message and threshold it counted. */
interface PreviewState {
  message: string
  months: string
  count: number
}

/**
 * What a live send reported. The action's result may grow (queued batches, a note from the
 * server), so the extra fields are read defensively and anything unknown is ignored.
 */
export interface WinBackSendSummary {
  count: number
  sent: number
  skipped: number
  queued: number | null
  note: string | null
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function summariseWinBackResult(result: unknown): WinBackSendSummary {
  const record = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
  const note = typeof record.message === 'string' && record.message.trim() ? record.message.trim() : null
  return {
    count: readNumber(record.count) ?? 0,
    sent: readNumber(record.sent) ?? 0,
    skipped: readNumber(record.skipped) ?? 0,
    queued: readNumber(record.queued),
    note,
  }
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`
}

export function describeWinBackSend(summary: WinBackSendSummary): string {
  const parts: string[] = []
  if (summary.queued !== null && summary.queued > 0) {
    parts.push(`${plural(summary.queued, 'text')} queued to send in batches`)
  }
  if (summary.sent > 0 || parts.length === 0) {
    parts.push(`${plural(summary.sent, 'text')} sent`)
  }
  if (summary.skipped > 0) {
    parts.push(`${summary.skipped.toLocaleString()} skipped`)
  }
  return `Win-back campaign: ${parts.join(', ')} (of ${summary.count.toLocaleString()} eligible).`
}

export function WinBackCampaign() {
  const [open, setOpen] = useState(false)
  const [inactiveMonths, setInactiveMonths] = useState('6')
  const [message, setMessage] = useState(
    "The Anchor: Hi, it's been a while. Fancy a Sunday roast, a pint in the garden or a quiz night? Book at the-anchor.pub or call 01753 682707."
  )
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [lastResult, setLastResult] = useState<WinBackSendSummary | null>(null)

  const [isPreviewing, startPreviewTransition] = useTransition()
  const [isSending, startSendTransition] = useTransition()

  const trimmedMessage = message.trim()
  // A preview only counts for the message and threshold it was run on. Anything changed since
  // means the count on screen is not the audience a send would reach.
  const currentPreview =
    preview && preview.message === trimmedMessage && preview.months === inactiveMonths ? preview : null

  function handlePreview() {
    const previewMessage = trimmedMessage
    const previewMonths = inactiveMonths
    startPreviewTransition(async () => {
      const result = await sendWinBackCampaign({
        inactiveSinceMonths: Number(previewMonths),
        message: previewMessage,
        dryRun: true,
      })
      if (result.error) {
        toast.error(result.error)
        return
      }
      setPreview({ message: previewMessage, months: previewMonths, count: result.count ?? 0 })
    })
  }

  function handleSendConfirmed() {
    if (!currentPreview) return
    const sendMessage = currentPreview.message
    const sendMonths = currentPreview.months
    setConfirmOpen(false)
    startSendTransition(async () => {
      const result = await sendWinBackCampaign({
        inactiveSinceMonths: Number(sendMonths),
        message: sendMessage,
        dryRun: false,
      })
      if (result.error) {
        toast.error(result.error)
        return
      }
      const summary = summariseWinBackResult(result)
      setLastResult(summary)
      setPreview(null)
      toast.success(describeWinBackSend(summary))
    })
  }

  const charCount = trimmedMessage.length
  const isOverLimit = charCount > MAX_CHARS
  const segments = countSmsSegments(trimmedMessage)
  const isMessageValid = charCount > 0 && !isOverLimit
  const isBusy = isSending || isPreviewing
  const canPreview = isMessageValid && !isBusy
  const canSend = isMessageValid && !isBusy && currentPreview !== null && currentPreview.count > 0

  return (
    <Card>
      <CardHeader
        title="Win-Back Campaign"
        subtitle="Send a targeted SMS to opted-in customers who haven't booked in a while"
        action={
          <div className="flex items-center gap-2">
            {lastResult !== null && (
              <Badge tone="success" size="sm">
                Last run: {lastResult.queued ? `${lastResult.queued} queued` : `${lastResult.sent} sent`} of {lastResult.count}
              </Badge>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
            >
              {open ? 'Hide' : 'Set Up Campaign'}
            </Button>
          </div>
        }
      />

      {/* Collapsible body */}
      {open && (
        <CardBody className="space-y-4">
          {/* Inactivity threshold */}
          <div className="max-w-xs">
            <Select
              label="Customers inactive for"
              value={inactiveMonths}
              onChange={(e) => setInactiveMonths(e.target.value)}
              options={INACTIVE_OPTIONS}
            />
          </div>

          {/* Message composer. No maxLength: a pasted message that is too long shows the error and
              the red counter rather than being cut off silently. */}
          <div>
            <Textarea
              id="win-back-message"
              label="SMS message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={4}
              error={isOverLimit ? `Message must be ${MAX_CHARS} characters or fewer.` : undefined}
              placeholder="Type your SMS message here…"
            />
            <p
              className={`mt-1 text-right text-xs ${isOverLimit ? 'text-danger-fg font-semibold' : 'text-text-muted'}`}
              aria-live="polite"
            >
              {charCount}/{MAX_CHARS}
              {charCount > 0 && segments > 1 ? ` (${segments} SMS segments per customer)` : ''}
            </p>
          </div>

          {/* Preview result */}
          {currentPreview !== null ? (
            <Alert tone="info" size="sm" role="status">
              This campaign will send to{' '}
              <strong>{plural(currentPreview.count, 'customer')}</strong>{' '}
              inactive for {currentPreview.months}+ months.
            </Alert>
          ) : preview !== null ? (
            <Alert tone="warning" size="sm" role="status">
              The message or threshold has changed since the last preview. Preview again before sending.
            </Alert>
          ) : null}

          <FormFooter>
            <Button
              type="button"
              variant="secondary"
              onClick={handlePreview}
              disabled={!canPreview}
              loading={isPreviewing}
            >
              Preview
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => setConfirmOpen(true)}
              disabled={!canSend}
              loading={isSending}
              title={currentPreview === null ? 'Run a preview first' : undefined}
            >
              Send Campaign
            </Button>
          </FormFooter>
        </CardBody>
      )}

      {/* Confirm dialog */}
      <ConfirmDialog
        open={confirmOpen && currentPreview !== null}
        onClose={() => setConfirmOpen(false)}
        onConfirm={handleSendConfirmed}
        title="Send Win-Back Campaign"
        message={
          currentPreview
            ? `This texts ${plural(currentPreview.count, 'opted-in customer')} who have not booked in the last ${currentPreview.months} months. Texts cannot be recalled once sent.`
            : ''
        }
        confirmLabel="Send Campaign"
        tone="danger"
      />
    </Card>
  )
}
