'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { updateQuote } from '@/app/actions/quotes'
import type { InvoiceVendor, LineItemCatalogItem, QuoteWithDetails } from '@/types/invoices'
import {
  PageLayout,
  Card,
  CardHeader,
  CardBody,
  Button,
  LinkButton,
  Input,
  Select,
  Textarea,
  Field,
  Alert,
  FormFooter,
  toast,
} from '@/ds'
import { quotePageTitle } from '@/app/(authenticated)/invoices/_shared/nav'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import {
  LineItemsEditor,
  newLineItem,
  toLineItemPayload,
  type EditableLineItem,
} from '@/components/features/invoices/LineItemsEditor'

interface EditQuoteClientProps {
  quote: QuoteWithDetails
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
}

/**
 * The Edit Quote form. The page checks the edit permission, loads the quote, the vendors and
 * the catalogue on the server, and only renders this for an unconverted draft, sent or expired
 * quote.
 */
export default function EditQuoteClient({ quote, vendors, catalogItems }: EditQuoteClientProps) {
  const router = useRouter()
  const quoteId = quote.id
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [selectedVendor, setSelectedVendor] = useState(quote.vendor_id || '')
  const [quoteDate, setQuoteDate] = useState(quote.quote_date)
  const [validUntil, setValidUntil] = useState(quote.valid_until)
  const [reference, setReference] = useState(quote.reference || '')
  const [quoteDiscount, setQuoteDiscount] = useState(quote.quote_discount_percentage || 0)
  const [notes, setNotes] = useState(quote.notes || '')
  const [internalNotes, setInternalNotes] = useState(quote.internal_notes || '')
  const [lineItems, setLineItems] = useState<EditableLineItem[]>(() => {
    const items = (quote.line_items || []).map((item) =>
      newLineItem({
        catalog_item_id: item.catalog_item_id ?? undefined,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percentage: item.discount_percentage,
        vat_rate: item.vat_rate,
      })
    )
    return items.length > 0 ? items : [newLineItem()]
  })

  // The shared calculation, so the form shows exactly what will be saved (VAT per line).
  const totals = useMemo(
    () =>
      calculateInvoiceTotals(
        lineItems.map((item) => ({
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percentage: item.discount_percentage,
          vat_rate: item.vat_rate,
        })),
        quoteDiscount
      ),
    [lineItems, quoteDiscount]
  )

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()

    if (!selectedVendor) {
      setError('Please select a vendor')
      return
    }

    if (lineItems.length === 0) {
      setError('Please add at least one line item')
      return
    }

    const hasInvalidItems = lineItems.some(
      (item) => !item.description || item.quantity <= 0 || item.unit_price < 0
    )

    if (hasInvalidItems) {
      setError('Please fill in all line items with valid values')
      return
    }

    setSubmitting(true)
    setError(null)

    try {
      const formData = new FormData()
      formData.append('quote_id', quoteId)
      formData.append('vendor_id', selectedVendor)
      formData.append('quote_date', quoteDate)
      formData.append('valid_until', validUntil)
      formData.append('reference', reference)
      formData.append('quote_discount_percentage', quoteDiscount.toString())
      formData.append('notes', notes)
      formData.append('internal_notes', internalNotes)
      formData.append('line_items', JSON.stringify(toLineItemPayload(lineItems)))

      const result = await updateQuote(formData)

      if (result.error) {
        throw new Error(result.error)
      }

      toast.success('Quote updated successfully')
      router.push(`/quotes/${quoteId}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update quote')
      toast.error('Failed to update quote')
    } finally {
      setSubmitting(false)
    }
  }

  const backHref = `/quotes/${quoteId}`
  const alreadySent = quote.status === 'sent' || quote.status === 'expired'

  return (
    <PageLayout
      title="Edit Quote"
      subtitle="Update quote details"
      // Back to the quote page, named as that page is titled ("Quote Q-001").
      backButton={{ label: `Back to ${quotePageTitle(quote.quote_number)}`, href: backHref }}
    >
      {alreadySent && (
        <Alert tone="warning" title="This quote has already been sent">
          The customer has the version you sent. Saving changes here does not send them a new copy:
          email the quote again once you have saved, so they see the same figures as you.
        </Alert>
      )}

      {error && (
        <Alert tone="danger" title="Error">{error}</Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Quote Details */}
        <Card>
          <CardHeader title="Quote Details" subtitle={quote.quote_number} />
          <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select
                value={selectedVendor}
                onChange={(e) => setSelectedVendor(e.target.value)}
                required
              >
                <option value="">Select a vendor</option>
                {vendors.map((vendor) => (
                  <option key={vendor.id} value={vendor.id}>
                    {vendor.name}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Reference/PO Number">
              <Input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Optional reference"
              />
            </Field>

            <Field label="Quote Date" required>
              <Input
                type="date"
                value={quoteDate}
                onChange={(e) => setQuoteDate(e.target.value)}
                required
              />
            </Field>

            <Field label="Valid Until" required>
              <Input
                type="date"
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
                required
              />
            </Field>
          </CardBody>
        </Card>

        <LineItemsEditor
          items={lineItems}
          onChange={setLineItems}
          catalogItems={catalogItems}
          lineTotals={totals.lineBreakdown.map((line) => line.total)}
          minItems={1}
        />

        {/* Quote-level Discount and Notes */}
        <Card>
          <CardHeader title="Discount & Notes" />
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                label="Quote Discount %"
                hint="Applied to subtotal after line item discounts"
              >
                <Input
                  type="number"
                  value={quoteDiscount}
                  onChange={(e) => setQuoteDiscount(parseFloat(e.target.value) || 0)}
                  min="0"
                  max="100"
                  step="0.01"
                />
              </Field>
            </div>

            <Field label="Notes (visible on quote)">
              <Textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
                placeholder="Any notes to include on the quote..."
              />
            </Field>

            <Field label="Internal Notes (not visible on quote)">
              <Textarea
                value={internalNotes}
                onChange={(e) => setInternalNotes(e.target.value)}
                rows={3}
                placeholder="Internal notes for your reference..."
              />
            </Field>
          </CardBody>
        </Card>

        {/* Totals Summary */}
        <Card>
          <CardHeader title="Summary" />
          <CardBody className="space-y-2">
            <div className="flex justify-between">
              <span className="text-text-muted">Subtotal:</span>
              <span className="font-medium">£{totals.subtotalBeforeInvoiceDiscount.toFixed(2)}</span>
            </div>

            {totals.invoiceDiscountAmount > 0 && (
              <div className="flex justify-between text-danger-fg">
                <span>Quote Discount ({quoteDiscount}%):</span>
                <span>-£{totals.invoiceDiscountAmount.toFixed(2)}</span>
              </div>
            )}

            <div className="flex justify-between">
              <span className="text-text-muted">VAT:</span>
              <span className="font-medium">£{totals.vatAmount.toFixed(2)}</span>
            </div>

            <div className="flex justify-between border-t border-border pt-2 text-lg font-bold">
              <span>Total:</span>
              <span>£{totals.totalAmount.toFixed(2)}</span>
            </div>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={backHref} variant="secondary" disabled={submitting}>
            Cancel
          </LinkButton>
          <Button variant="primary" type="submit" loading={submitting} disabled={submitting}>
            Save Changes
          </Button>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
