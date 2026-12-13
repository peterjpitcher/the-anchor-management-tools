'use client'

import { invoiceBalanceDue } from '@/lib/invoices/balance'

import { useEffect, useMemo, useState } from 'react'
import { sendChasePaymentEmail, getInvoiceEmailLogs } from '@/app/actions/email'
import { Modal, Icon, Button, Input, Textarea, Field, Alert, toast } from '@/ds'
import type { InvoiceWithDetails } from '@/types/invoices'
import { useSupabase } from '@/components/providers/SupabaseProvider'
import { formatDateInLondon, formatDateTimeInLondon, getTodayIsoDate } from '@/lib/dateUtils'
import {
  buildDefaultChaseEmailDraft,
  invoiceCanOfferPayPal,
  invoiceDaysOverdue,
  PAY_ONLINE_POSTSCRIPT_NOTE,
} from '@/lib/invoices/email-drafts'

interface ChasePaymentModalProps {
  invoice: InvoiceWithDetails
  /**
   * The first name to greet, resolved on the server (`getInvoiceEmailDraftContext`).
   * Never the company name. Nothing means "Hi there".
   */
  greetingName?: string | null
  /**
   * The event date of the private booking this invoice belongs to, also from the server.
   * When set, the draft names the booking at The Anchor so the customer can place it.
   */
  bookingEventDate?: string | null
  isOpen: boolean
  onClose: () => void
  onSuccess?: () => void
}

export function ChasePaymentModal({ invoice, greetingName, bookingEventDate, isOpen, onClose, onSuccess }: ChasePaymentModalProps) {
  const supabase = useSupabase()
  // Separate To and CC fields for clarity
  const [toEmails, setToEmails] = useState('')
  const [ccEmails, setCcEmails] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastChaseDate, setLastChaseDate] = useState<string | null>(null)
  const [recentChaseWarning, setRecentChaseWarning] = useState<boolean>(false)
  
  // Days overdue are counted between two London calendar dates, the same way the server
  // counts them before it agrees to send. Subtracting `new Date()` from the due date here
  // made the figure depend on the time of day and on the laptop's time zone.
  const todayIso = getTodayIsoDate()
  const daysOverdue = invoiceDaysOverdue(invoice.due_date, todayIso)
  const outstandingAmount = invoiceBalanceDue(invoice)

  const { subject: defaultSubject, body: defaultBody } = buildDefaultChaseEmailDraft(invoice, {
    firstName: greetingName,
    todayIso,
    bookingEventDate,
  })
  const [subject, setSubject] = useState(defaultSubject)
  const [body, setBody] = useState(defaultBody)

  // A newly issued credit must update a mounted dialog before it is sent.
  useEffect(() => {
    if (!isOpen) return
    setSubject(defaultSubject)
    setBody(defaultBody)
  }, [isOpen, defaultSubject, defaultBody])

  // Load email logs
  useEffect(() => {
    if (!isOpen) return
    
    async function checkLogs() {
      try {
        const result = await getInvoiceEmailLogs(invoice.id)
        if (result.logs && result.logs.length > 0) {
          const lastLog = result.logs[0]
          setLastChaseDate(lastLog.created_at)

          // Check if less than 48 hours
          const lastDate = new Date(lastLog.created_at)
          const diffHours = (new Date().getTime() - lastDate.getTime()) / (1000 * 60 * 60)
          if (diffHours < 48) {
            setRecentChaseWarning(true)
          }
        }
      } catch {
        // The warning about a recent chase is a courtesy; without it the modal still works.
      }
    }
    checkLogs()
  }, [isOpen, invoice.id])

  // Prefill To with Primary contact, CC with all other contacts + vendor default emails (excluding Primary)
  useEffect(() => {
    let active = true
    async function loadPrimary() {
      const vendorId = invoice.vendor?.id
      if (!isOpen || !vendorId) return
      const { data: contacts } = await supabase
        .from('invoice_vendor_contacts')
        .select('email, is_primary')
        .eq('vendor_id', vendorId)
        .order('is_primary', { ascending: false })
      if (!active) return
      const vendorEmails = (invoice.vendor?.email ? String(invoice.vendor.email).split(/[;,]/) : [])
        .map(s => s.trim())
        .filter(Boolean)
      const contactEmails = (contacts || []).map((c: any) => c.email).filter(Boolean)
      const primaryEmail = ((contacts || [])).find((c: any) => c.is_primary)?.email || vendorEmails[0] || ''
      const all = Array.from(new Set([...vendorEmails, ...contactEmails]))
      const cc = all.filter(e => e && e !== primaryEmail)
      setToEmails(primaryEmail || '')
      setCcEmails(cc.join(', '))
    }
    loadPrimary()
    return () => { active = false }
  }, [isOpen, supabase, invoice.vendor?.id, invoice.vendor?.email])

  async function handleSend() {
    if (!toEmails) {
      setError('Please enter a recipient email address')
      return
    }

    setSending(true)
    setError(null)

    try {
      const formData = new FormData()
      formData.append('invoiceId', invoice.id)
      // Combine To and CC for backend; it will split and place Primary in To
      const combined = [toEmails, ccEmails].filter(Boolean).join(', ')
      formData.append('recipientEmail', combined)
      formData.append('subject', subject)
      formData.append('body', body)

      const result = await sendChasePaymentEmail(formData)

      if (result.error) {
        setError(result.error)
      } else if ('deduplicated' in result && result.deduplicated) {
        // An identical chase within the hour is treated as a duplicate and nothing is sent.
        // Say so, or a deliberate second chase closes as if it had gone.
        setError(
          'This exact chase was already sent in the last hour, so it was not sent again. Change the wording to send it again now.'
        )
      } else {
        // The chase has gone, so the dialog closes either way. A warning means something
        // after the send did not save, and closing silently used to hide that.
        if ('warnings' in result && result.warnings && result.warnings.length > 0) {
          toast.warning(`Chase sent, but check this: ${result.warnings.join('. ')}`, { duration: 10000 })
        }
        if (onSuccess) {
          onSuccess()
        }
        onClose()
      }
    } catch {
      setError('Failed to send chase email')
    } finally {
      setSending(false)
    }
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Chase Payment"
      description={`Invoice ${invoice.invoice_number} is ${daysOverdue} ${daysOverdue === 1 ? 'day' : 'days'} overdue`}
      width="lg"
      footer={
        <>
          <Button
            variant="secondary"
            onClick={onClose}
            disabled={sending}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handleSend}
            disabled={!toEmails}
            loading={sending}
            leftIcon={<Icon name="send" size={16} />}
          >
            Send Reminder
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {recentChaseWarning && lastChaseDate && (
          <Alert
            tone="warning"
            title="Recent Reminder Sent"
          >
            {`A payment reminder was already sent on ${formatDateInLondon(lastChaseDate)} at ${formatDateTimeInLondon(lastChaseDate, { hour: '2-digit', minute: '2-digit' })}. Sending another one so soon might be aggressive.`}
          </Alert>
        )}

        {error && (
          <Alert tone="danger">{error}</Alert>
        )}

        <Field label="To" hint="Primary recipient. Usually the vendor's primary contact.">
          <Input
            type="text"
            value={toEmails}
            onChange={(e) => setToEmails(e.target.value)}
            placeholder="primary.contact@example.com"
          />
        </Field>

        <Field label="CC" hint="Separate multiple emails with commas or semicolons.">
          <Input
            type="text"
            value={ccEmails}
            onChange={(e) => setCcEmails(e.target.value)}
            placeholder="accounts@example.com, ops@example.com"
          />
        </Field>

        <Input
          label="Subject"
          type="text"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
        />

        <Textarea
          label="Message"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={12}
          hint={invoiceCanOfferPayPal(invoice) ? PAY_ONLINE_POSTSCRIPT_NOTE : undefined}
        />

        <Alert tone="warning" title="Attachment">
          <p>{`Invoice ${invoice.invoice_number} (PDF format) will be attached as a reminder.`}</p>
          <p className="mt-2">
            <strong>Outstanding:</strong> £{outstandingAmount.toFixed(2)} • <strong>Due:</strong> {formatDateInLondon(invoice.due_date)}
          </p>
        </Alert>
      </div>
    </Modal>
  )
}
