'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createQuote } from '@/app/actions/quotes'
import type { InvoiceVendor, LineItemCatalogItem } from '@/types/invoices'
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
import { BACK_TO_QUOTES } from '@/app/(authenticated)/invoices/_shared/nav'
import { getTodayIsoDate, getLocalIsoDateDaysAhead } from '@/lib/dateUtils'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import {
  LineItemsEditor,
  toLineItemPayload,
  type EditableLineItem,
} from '@/components/features/invoices/LineItemsEditor'

interface NewQuoteClientProps {
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
  /** Set when the server could not load the vendors or the catalogue. */
  loadError: string | null
}

/**
 * The New Quote form. The page checks the create permission and loads the vendors and the
 * catalogue on the server, so the form is ready on first paint.
 */
export default function NewQuoteClient({ vendors, catalogItems, loadError }: NewQuoteClientProps) {
  const router = useRouter()
  const [loading, setLoading] = useState(false)
  const [vendorId, setVendorId] = useState('')
  const [quoteDate, setQuoteDate] = useState(getTodayIsoDate())
  const [validUntil, setValidUntil] = useState(getLocalIsoDateDaysAhead(30))
  const [reference, setReference] = useState('')
  const [lineItems, setLineItems] = useState<EditableLineItem[]>([])
  const [quoteDiscountPercentage, setQuoteDiscountPercentage] = useState(0)
  const [notes, setNotes] = useState('')
  const [internalNotes, setInternalNotes] = useState('')
  const [error, setError] = useState<string | null>(loadError)

  const layoutProps = {
    title: 'New Quote',
    subtitle: 'Create a new quote',
    backButton: BACK_TO_QUOTES,
  }

  // The shared calculation, so the form shows exactly what will be saved (VAT per line).
  const quoteTotals = useMemo(
    () =>
      calculateInvoiceTotals(
        lineItems.map((item) => ({
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percentage: item.discount_percentage,
          vat_rate: item.vat_rate,
        })),
        quoteDiscountPercentage
      ),
    [lineItems, quoteDiscountPercentage]
  )

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!vendorId || lineItems.length === 0) {
      setError('Please select a vendor and add at least one line item')
      return
    }

    setLoading(true)
    setError(null)

    try {
      const formData = new FormData()
      formData.append('vendor_id', vendorId)
      formData.append('quote_date', quoteDate)
      formData.append('valid_until', validUntil)
      formData.append('reference', reference)
      formData.append('quote_discount_percentage', quoteDiscountPercentage.toString())
      formData.append('notes', notes)
      formData.append('internal_notes', internalNotes)

      formData.append('line_items', JSON.stringify(toLineItemPayload(lineItems)))

      const result = await createQuote(formData)

      if (result.error) {
        throw new Error(result.error)
      }

      toast.success('Quote created successfully')
      router.push(`/quotes/${result.quote?.id}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create quote')
      toast.error('Failed to create quote')
      setLoading(false)
    }
  }

  const totals = {
    subtotal: quoteTotals.subtotalBeforeInvoiceDiscount,
    discount: quoteTotals.invoiceDiscountAmount,
    vat: quoteTotals.vatAmount,
    total: quoteTotals.totalAmount,
  }

  return (
    <PageLayout {...layoutProps}>
      {error && (
        <Alert tone="danger" title="Error">{error}</Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        <Card>
          <CardHeader title="Quote Details" />
          <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select
                value={vendorId}
                onChange={(e) => setVendorId(e.target.value)}
                required
              >
                <option value="">Select a vendor</option>
                {vendors.map(vendor => (
                  <option key={vendor.id} value={vendor.id}>
                    {vendor.name}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Reference">
              <Input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="PO number or reference"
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
          lineTotals={quoteTotals.lineBreakdown.map((line) => line.total)}
        />

        <Card>
          <CardHeader title="Quote Summary" />
          <CardBody className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div className="space-y-4">
              <Field label="Quote Discount (%)">
                <Input
                  type="number"
                  value={quoteDiscountPercentage}
                  onChange={(e) => setQuoteDiscountPercentage(parseFloat(e.target.value) || 0)}
                  min="0"
                  max="100"
                  step="0.01"
                />
              </Field>

              <Field label="Notes (visible on quote)">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                  placeholder="Terms, conditions, special instructions, etc."
                />
              </Field>

              <Field label="Internal Notes">
                <Textarea
                  value={internalNotes}
                  onChange={(e) => setInternalNotes(e.target.value)}
                  rows={3}
                  placeholder="Private notes about this quote"
                />
              </Field>
            </div>

            <Card variant="secondary">
              <CardHeader title="Summary" />
              <CardBody className="space-y-2 text-sm sm:text-base">
                <div className="flex justify-between">
                  <span>Subtotal:</span>
                  <span className="font-medium">£{totals.subtotal.toFixed(2)}</span>
                </div>
                {totals.discount > 0 && (
                  <div className="flex justify-between text-success-fg">
                    <span>Quote Discount: </span>
                    <span>-£{totals.discount.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span>VAT:</span>
                  <span className="font-medium">£{totals.vat.toFixed(2)}</span>
                </div>
                <div className="border-t border-border pt-2">
                  <div className="flex justify-between text-base font-semibold sm:text-lg">
                    <span>Total:</span>
                    <span>£{totals.total.toFixed(2)}</span>
                  </div>
                </div>
              </CardBody>
            </Card>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={BACK_TO_QUOTES.href} variant="secondary">
            Cancel
          </LinkButton>
          <Button variant="primary"
            type="submit"
            disabled={lineItems.length === 0}
            loading={loading}
          >
            Create Quote
          </Button>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
