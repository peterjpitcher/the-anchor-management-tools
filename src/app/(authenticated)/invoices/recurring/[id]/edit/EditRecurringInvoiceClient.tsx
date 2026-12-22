'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { updateRecurringInvoice } from '@/app/actions/recurring-invoices'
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
import type { InvoiceVendor, RecurringFrequency, LineItemCatalogItem, RecurringInvoiceWithDetails } from '@/types/invoices'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import {
  LineItemsEditor,
  newLineItem,
  toLineItemPayload,
  type EditableLineItem,
} from '@/components/features/invoices/LineItemsEditor'

interface EditRecurringInvoiceClientProps {
  recurringInvoice: RecurringInvoiceWithDetails
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
}

/**
 * The Edit Recurring Invoice form. The page checks the edit permission and loads the template,
 * the vendors and the catalogue on the server.
 */
export default function EditRecurringInvoiceClient({ recurringInvoice, vendors, catalogItems }: EditRecurringInvoiceClientProps) {
  const router = useRouter()
  const recurringInvoiceId = recurringInvoice.id
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [vendorId, setVendorId] = useState(recurringInvoice.vendor_id)
  const [frequency, setFrequency] = useState<RecurringFrequency>(recurringInvoice.frequency)
  const [startDate, setStartDate] = useState(recurringInvoice.start_date)
  const [nextInvoiceDate, setNextInvoiceDate] = useState(recurringInvoice.next_invoice_date)
  const [endDate, setEndDate] = useState(recurringInvoice.end_date || '')
  const [daysBefore, setDaysBefore] = useState(recurringInvoice.days_before_due)
  const [reference, setReference] = useState(recurringInvoice.reference || '')
  const [invoiceDiscount, setInvoiceDiscount] = useState(recurringInvoice.invoice_discount_percentage)
  const [notes, setNotes] = useState(recurringInvoice.notes || '')
  const [internalNotes, setInternalNotes] = useState(recurringInvoice.internal_notes || '')
  const [isActive, setIsActive] = useState(recurringInvoice.is_active)
  const [lineItems, setLineItems] = useState<EditableLineItem[]>(() =>
    (recurringInvoice.line_items || []).map((item) =>
      newLineItem({
        catalog_item_id: item.catalog_item_id || undefined,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percentage: item.discount_percentage,
        vat_rate: item.vat_rate,
      })
    )
  )

  // The shared calculation, so the form shows exactly what each invoice will charge (VAT per line).
  const calculated = useMemo(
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
      formData.append('id', recurringInvoiceId) // Add the ID to the FormData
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
      formData.append('is_active', isActive.toString())
      formData.append('line_items', JSON.stringify(toLineItemPayload(lineItems)))

      const result = await updateRecurringInvoice(formData)
      
      if (result.error) {
        throw new Error(result.error)
      }

      toast.success('Recurring invoice updated successfully')
      router.push('/invoices/recurring')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update recurring invoice')
    } finally {
      setSubmitting(false)
    }
  }

  // Cancel and the back button both return to the recurring invoice this page edits.
  const backHref = `/invoices/recurring/${recurringInvoiceId}`
  const layoutProps = {
    title: 'Edit Recurring Invoice',
    subtitle: 'Update recurring invoice template',
    backButton: { label: 'Back to Recurring Invoice', href: backHref },
  }

  const totals = {
    subtotal: calculated.subtotalBeforeInvoiceDiscount,
    invoiceDiscountAmount: calculated.invoiceDiscountAmount,
    totalVat: calculated.vatAmount,
    total: calculated.totalAmount,
    lineBreakdown: calculated.lineBreakdown,
  }

  return (
    <PageLayout {...layoutProps}>
      {error && <Alert tone="danger">{error}</Alert>}

      <form onSubmit={handleSubmit} className="space-y-6">

        <Card>
          <CardHeader title="Template Details" />
          <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select
                value={vendorId}
                onChange={(e) => setVendorId(e.target.value)}
                required
              >
                <option value="">Select a vendor...</option>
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
                onChange={(e) => setStartDate(e.target.value)}
                required
              />
            </Field>

            <Field
              label="Next Invoice Date"
              required
              hint="Controls when the next invoice will be generated."
            >
              <Input
                type="date"
                value={nextInvoiceDate}
                onChange={(e) => setNextInvoiceDate(e.target.value)}
                min={startDate}
                required
              />
            </Field>

            <Field label="End Date" hint="Leave blank for ongoing">
              <Input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                min={startDate}
              />
            </Field>

            <Field label="Days Before Due" required>
              <Input
                type="number"
                value={daysBefore}
                onChange={(e) => setDaysBefore(parseInt(e.target.value) || 30)}
                min="0"
                required
              />
            </Field>

            <Field label="Reference">
              <Input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Optional reference"
              />
            </Field>

            <Field label="Invoice Discount (%)">
              <Input
                type="number"
                value={invoiceDiscount}
                onChange={(e) => setInvoiceDiscount(parseFloat(e.target.value) || 0)}
                min="0"
                max="100"
                step="0.01"
              />
            </Field>

            <Field label="Status">
              <Select
                value={isActive ? 'active' : 'inactive'}
                onChange={(e) => setIsActive(e.target.value === 'active')}
              >
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </Select>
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

        <Card>
          <CardHeader title="Additional Information" />
          <CardBody className="space-y-4">
            <Field label="Notes" hint="Will appear on invoices">
              <Textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
              />
            </Field>

            <Field label="Internal Notes" hint="For internal use only">
              <Textarea
                value={internalNotes}
                onChange={(e) => setInternalNotes(e.target.value)}
                rows={3}
              />
            </Field>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Summary" />
          <CardBody className="space-y-2">
            <div className="flex justify-between">
              <span>Subtotal:</span>
              <span>£{totals.subtotal.toFixed(2)}</span>
            </div>
            {invoiceDiscount > 0 && (
              <div className="flex justify-between text-sm">
                <span>Invoice Discount ({invoiceDiscount}%):</span>
                <span>-£{totals.invoiceDiscountAmount.toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span>VAT:</span>
              <span>£{totals.totalVat.toFixed(2)}</span>
            </div>
            <div className="flex justify-between font-bold text-lg pt-2 border-t border-border">
              <span>Total:</span>
              <span>£{totals.total.toFixed(2)}</span>
            </div>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={backHref} variant="secondary">
            Cancel
          </LinkButton>
          <Button variant="primary"
            type="submit"
            loading={submitting}
            disabled={!vendorId || lineItems.length === 0}
          >
            Save Changes
          </Button>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
