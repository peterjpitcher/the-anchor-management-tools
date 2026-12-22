'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, Input, Modal, PageLoading, Textarea, toast } from '@/ds'
import { sendCustomerEmail } from '@/app/actions/customerEmailActions'
import {
  clearCustomerEmailBlock,
  getCustomerEmailBlock,
  type CustomerEmailBlock,
} from '@/app/actions/emailSuppressionActions'
import { requestThreadRefresh } from '../_lib/thread-refresh'

interface CustomerEmailModalProps {
  open: boolean
  onClose: () => void
  customerId: string
  customerName: string
  email: string
  /** Clearing a block needs customers manage_contact_preferences, as clearCustomerEmailBlock checks. */
  canClearBlock: boolean
}

/** "Email Customer": a hand-written service email, with the address's consent and delivery state. */
export function CustomerEmailModal({
  open,
  onClose,
  customerId,
  customerName,
  email,
  canClearBlock,
}: CustomerEmailModalProps): React.JSX.Element {
  const router = useRouter()
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)
  // The modal used to show nothing but the address. Staff could not see that the guest had
  // unsubscribed, that the address had bounced, or that it was suppressed and the send was
  // going to be refused before it left the building.
  const [emailBlock, setEmailBlock] = useState<CustomerEmailBlock | null>(null)
  const [emailBlockLoading, setEmailBlockLoading] = useState(false)
  const [clearingBlock, setClearingBlock] = useState(false)

  /**
   * `email_suppressions` is service-role only, so this comes from a server action. A failure
   * leaves the block null and the modal shows no consent panel: staff can still send, which is
   * the right trade for a service message they are writing by hand.
   */
  const loadEmailBlock = useCallback(async () => {
    setEmailBlockLoading(true)
    try {
      const result = await getCustomerEmailBlock(customerId)
      setEmailBlock(result.block ?? null)
    } catch {
      setEmailBlock(null)
    } finally {
      setEmailBlockLoading(false)
    }
  }, [customerId])

  useEffect(() => {
    if (open) void loadEmailBlock()
  }, [open, loadEmailBlock])

  function close() {
    if (sending) return
    onClose()
  }

  async function handleClearBlock() {
    setClearingBlock(true)
    try {
      const result = await clearCustomerEmailBlock(customerId)
      if (result.error) {
        toast.error(result.error)
        return
      }
      toast.success('Email to this address is unblocked')
      await loadEmailBlock()
      // The Contact Preferences card shows the same state.
      router.refresh()
    } catch {
      toast.error('Failed to clear the block')
    } finally {
      setClearingBlock(false)
    }
  }

  async function handleSend() {
    if (!subject.trim() || !body.trim()) return
    setSending(true)
    try {
      const result = await sendCustomerEmail(customerId, subject, body)
      if (result.error) {
        toast.error(result.error)
        return
      }
      toast.success('Email sent')
      setSubject('')
      setBody('')
      onClose()
      // The sent email belongs in the thread straight away.
      requestThreadRefresh(customerId)
    } catch {
      toast.error('Failed to send email')
    } finally {
      setSending(false)
    }
  }

  const marketingOptedIn = Boolean(emailBlock?.marketingOptIn && !emailBlock.marketingOptedOutAt)

  return (
    <Modal
      open={open}
      onClose={close}
      title={`Email ${customerName}`}
      footer={
        <>
          <Button variant="secondary" type="button" onClick={close} disabled={sending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="button"
            onClick={handleSend}
            loading={sending}
            disabled={!subject.trim() || !body.trim()}
          >
            Send Email
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-text-muted">
          Sending to <span className="font-medium">{email}</span>
        </p>

        {/*
          This send carries no unsubscribe header and is not part of the marketing audience, so it
          is a service message about this customer's own business with us. The label says so: a
          member of staff could otherwise write a "come to the quiz on Friday" message to somebody
          who had unsubscribed, and nothing on screen would stop or even mention it.
        */}
        <Alert tone="info" size="sm" role="status">
          Service messages only. Use this for something to do with this customer, a booking, a
          payment or a reply. Anything promotional goes out as a marketing campaign, which carries
          the unsubscribe link.
        </Alert>

        {emailBlockLoading && <PageLoading inline label="Checking contact preferences" className="py-4" />}

        {emailBlock && (
          <div className="space-y-2 text-sm">
            <p className="text-text">
              Marketing email:{' '}
              <span className="font-medium">
                {marketingOptedIn ? 'opted in' : emailBlock.marketingOptedOutAt ? 'unsubscribed' : 'not opted in'}
              </span>
            </p>
            <p className="text-text">
              Delivery: <span className="font-medium">{emailBlock.emailStatus ?? 'unknown'}</span>
              {emailBlock.deliveryFailures > 0
                ? ` (${emailBlock.deliveryFailures} failed ${emailBlock.deliveryFailures === 1 ? 'send' : 'sends'})`
                : ''}
            </p>

            {/*
              WARN, DO NOT BLOCK. A service message to somebody who has unsubscribed from marketing
              is legitimate, and the person writing it can see the conversation it is part of.
            */}
            {!marketingOptedIn && (
              <Alert tone="warning" size="sm">
                This customer has not opted in to marketing email. Keep this message about their
                booking or their enquiry.
              </Alert>
            )}

            {(emailBlock.suppressed || emailBlock.deactivatedAt) && (
              <Alert tone="danger" size="sm">
                Email to this address is blocked
                {emailBlock.suppressionReason ? ` (${emailBlock.suppressionReason})` : ''}
                {emailBlock.lastFailureReason ? `: ${emailBlock.lastFailureReason}` : '.'} It will not
                send until the block is cleared.
                {canClearBlock && (
                  <div className="mt-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={handleClearBlock}
                      loading={clearingBlock}
                      disabled={sending}
                    >
                      Clear the Block and Try This Address Again
                    </Button>
                  </div>
                )}
              </Alert>
            )}
          </div>
        )}

        <Input
          label="Subject"
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          placeholder="Subject"
          disabled={sending}
        />
        <Textarea
          label="Message"
          value={body}
          onChange={(event) => setBody(event.target.value)}
          placeholder="Write your message…"
          rows={8}
          disabled={sending}
        />
      </div>
    </Modal>
  )
}
