'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createRecurringInvoice } from '@/app/actions/recurring-invoices'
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
import { getTodayIsoDate } from '@/lib/dateUtils'
import type { InvoiceVendor, RecurringFrequency, LineItemCatalogItem } from '@/types/invoices'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import {
  LineItemsEditor,
  newLineItem,
  toLineItemPayload,
  type EditableLineItem,
} from '@/components/features/invoices/LineItemsEditor'
import { BACK_TO_RECURRING } from '../../_shared/nav'

interface NewRecurringInvoiceClientProps {
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
  /** Set when the server could not load the vendors or the catalogue. */
  loadError: string | null
}

/**
 * The New Recurring Invoice form. The page checks the create permission and loads the vendors
 * and the catalogue on the server.
 */
export default function NewRecurringInvoiceClient({ vendors, catalogItems, loadError }: NewRecurringInvoiceClientProps) {
  const router = useRouter()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(loadError)

  // Form state
  const [vendorId, setVendorId] = useState('')
  const [frequency, setFrequency] = useState<RecurringFrequency>('monthly')
  const [startDate, setStartDate] = useState(getTodayIsoDate())
  const [nextInvoiceDate, setNextInvoiceDate] = useState(getTodayIsoDate())
  const [hasEditedNextInvoiceDate, setHasEditedNextInvoiceDate] = useState(false)
  const [endDate, setEndDate] = useState('')
  const [daysBefore, setDaysBefore] = useState(30)
  const [reference, setReference] = useState('')
  const [invoiceDiscount, setInvoiceDiscount] = useState(0)
  const [notes, setNotes] = useState('')
  const [internalNotes, setInternalNotes] = useState('')
  
  const [lineItems, setLineItems] = useState<EditableLineItem[]>(() => [newLineItem()])

  // The shared calculation, so the form shows exactly what each invoice will charge (VAT per line).
  const totals = useMemo(
    () =>
      calculateInvoiceTotals(
        lineItems.map((item) => ({
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_percentage: item.discount_percentage,
          vat_rate: item.vat_rate,
        })),
        invoiceDiscount
      ),
    [lineItems, invoiceDiscount]
  )

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setSubmitting(true)

    try {
      const formData = new FormData()
      formData.append('vendor_id', vendorId)
      formData.append('frequency', frequency)
      formData.append('start_date', startDate)
      formData.append('next_invoice_date', nextInvoiceDate)
      if (endDate) formData.append('end_date', endDate)
      formData.append('days_before_due', daysBefore.toString())
      if (reference) formData.append('reference', reference)
      formData.append('invoice_discount_percentage', invoiceDiscount.toString())
      if (notes) formData.append('notes', notes)
      if (internalNotes) formData.append('internal_notes', internalNotes)
      formData.append('line_items', JSON.stringify(toLineItemPayload(lineItems)))

      const result = await createRecurringInvoice(formData)
      
      if (result.error) {
        setError(result.error)
      } else if (result.success) {
        toast.success('Recurring invoice created successfully')
        router.push('/invoices/recurring')
      }
    } catch {
      setError('Failed to create recurring invoice')
    } finally {
      setSubmitting(false)
    }
  }

  const layoutProps = {
    title: 'New Recurring Invoice',
    subtitle: 'Set up automated invoice generation',
    backButton: BACK_TO_RECURRING,
  }

  const subtotal = totals.subtotalBeforeInvoiceDiscount
  const invoiceDiscountAmount = totals.invoiceDiscountAmount
  const totalVat = totals.vatAmount
  const total = totals.totalAmount

  return (
    <PageLayout {...layoutProps}>
      {error && (
        <Alert tone="danger">{error}</Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Basic Information */}
        <Card>
          <CardHeader title="Recurring Details" />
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

            <Field label="Frequency" required>
              <Select
                value={frequency}
                onChange={(e) => setFrequency(e.target.value as RecurringFrequency)}
                required
              >
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="yearly">Yearly</option>
              </Select>
            </Field>

            <Field label="Start Date" required>
              <Input
                type="date"
                value={startDate}
                onChange={(e) => {
                  const value = e.target.value
                  setStartDate(value)
                  if (!hasEditedNextInvoiceDate) {
                    setNextInvoiceDate(value)
                  }
                }}
                required
              />
            </Field>

            <Field
              label="Next Invoice Date"
              required
              hint="Controls when the next invoice will be generated. This can be adjusted without changing the start date."
            >
              <Input
                type="date"
                value={nextInvoiceDate}
                onChange={(e) => {
                  setHasEditedNextInvoiceDate(true)
                  setNextInvoiceDate(e.target.value)
                }}
                min={startDate}
                required
              />
            </Field>

            <Field label="End Date (Optional)">
              <Input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                min={startDate}
              />
            </Field>

            <Field label="Days Before Due" required hint="Number of days after invoice date until payment is due">
              <Input
                type="number"
                value={daysBefore}
                onChange={(e) => setDaysBefore(parseInt(e.target.value) || 0)}
                min="0"
                max="365"
                required
              />
            </Field>

            <Field label="Reference">
              <Input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="PO number or reference"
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

        {/* Invoice Settings */}
        <Card>
          <CardHeader title="Invoice Settings" />
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Invoice Discount %" hint="Discount applied to entire invoice after line discounts">
                <Input
                  type="number"
                  value={invoiceDiscount}
                  onChange={(e) => setInvoiceDiscount(parseFloat(e.target.value) || 0)}
                  step="0.01"
                  min="0"
                  max="100"
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Notes (Visible on Invoice)">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                />
              </Field>

              <Field label="Internal Notes">
                <Textarea
                  value={internalNotes}
                  onChange={(e) => setInternalNotes(e.target.value)}
                  rows={3}
                />
              </Field>
            </div>
          </CardBody>
        </Card>

        {/* Summary */}
        <Card>
          <CardHeader title="Summary (Per Invoice)" />
          <CardBody>
            <div className="ml-auto max-w-xs space-y-2">
              <div className="flex justify-between">
                <span>Subtotal:</span>
                <span className="font-medium">£{subtotal.toFixed(2)}</span>
              </div>

              {invoiceDiscount > 0 && (
                <div className="flex justify-between text-danger-fg">
                  <span>Invoice Discount ({invoiceDiscount}%):</span>
                  <span>-£{invoiceDiscountAmount.toFixed(2)}</span>
                </div>
              )}

              <div className="flex justify-between">
                <span>VAT:</span>
                <span className="font-medium">£{totalVat.toFixed(2)}</span>
              </div>

              <div className="flex justify-between border-t border-border pt-2 text-lg font-bold">
                <span>Total:</span>
                <span>£{total.toFixed(2)}</span>
              </div>
            </div>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={BACK_TO_RECURRING.href} variant="secondary">
            Cancel
          </LinkButton>
          <Button variant="primary"
            type="submit"
            disabled={submitting || !vendorId || lineItems.length === 0}
            loading={submitting}
          >
            Create Recurring Invoice
          </Button>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
