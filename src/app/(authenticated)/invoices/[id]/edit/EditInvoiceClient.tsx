'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { updateInvoice } from '@/app/actions/invoices'
import {
  PageLayout,
  Icon,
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
import type { InvoiceVendor, InvoiceWithDetails, LineItemCatalogItem } from '@/types/invoices'
import { usePermissions } from '@/contexts/PermissionContext'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import {
  LineItemsEditor,
  newLineItem,
  toLineItemPayload,
  type EditableLineItem,
} from '@/components/features/invoices/LineItemsEditor'
import { invoicePageTitle } from '../../_shared/nav'

interface EditInvoiceClientProps {
  /** A draft invoice: the page refuses anything else before rendering this form. */
  invoice: InvoiceWithDetails
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
}

/**
 * The Edit Invoice form. The page checks the edit permission and loads the invoice, the vendors
 * and the catalogue on the server, so the form is filled on first paint.
 */
export default function EditInvoiceClient({ invoice, vendors, catalogItems }: EditInvoiceClientProps) {
  const router = useRouter()
  const { hasPermission, loading: permissionsLoading } = usePermissions()
  // The server has already checked edit before rendering this form.
  const canEditInvoice = permissionsLoading || hasPermission('invoices', 'edit')
  const invoiceId = invoice.id

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Form state
  const [vendorId, setVendorId] = useState(invoice.vendor_id)
  const [invoiceDate, setInvoiceDate] = useState(invoice.invoice_date)
  const [dueDate, setDueDate] = useState(invoice.due_date)
  const [reference, setReference] = useState(invoice.reference || '')
  const [invoiceDiscountPercentage, setInvoiceDiscountPercentage] = useState(invoice.invoice_discount_percentage || 0)
  const [notes, setNotes] = useState(invoice.notes || '')
  const [internalNotes, setInternalNotes] = useState(invoice.internal_notes || '')
  const [lineItems, setLineItems] = useState<EditableLineItem[]>(() =>
    (invoice.line_items || []).map((item) =>
      newLineItem({
        catalog_item_id: item.catalog_item_id || undefined,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percentage: item.discount_percentage || 0,
        vat_rate: item.vat_rate,
      })
    )
  )

  const calculationInput = useMemo(
    () =>
      lineItems.map((item) => ({
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percentage: item.discount_percentage,
        vat_rate: item.vat_rate,
      })),
    [lineItems]
  )

  const invoiceTotals = useMemo(
    () => calculateInvoiceTotals(calculationInput, invoiceDiscountPercentage),
    [calculationInput, invoiceDiscountPercentage]
  )

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canEditInvoice) {
      toast.error('You do not have permission to edit invoices')
      return
    }

    if (lineItems.length === 0) {
      setError('Please add at least one line item')
      return
    }

    setSubmitting(true)
    setError(null)

    try {
      const formData = new FormData()
      formData.append('invoiceId', invoiceId)
      formData.append('vendor_id', vendorId)
      formData.append('invoice_date', invoiceDate)
      formData.append('due_date', dueDate)
      formData.append('reference', reference)
      formData.append('invoice_discount_percentage', invoiceDiscountPercentage.toString())
      formData.append('notes', notes)
      formData.append('internal_notes', internalNotes)
      formData.append('line_items', JSON.stringify(toLineItemPayload(lineItems)))

      const result = await updateInvoice(formData)
      
      if (result.error) {
        throw new Error(result.error)
      }

      toast.success('Invoice updated successfully')
      router.push(`/invoices/${invoiceId}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update invoice')
      setSubmitting(false)
    }
  }

  const backHref = `/invoices/${invoiceId}`
  const layoutProps = {
    title: 'Edit Invoice',
    subtitle: 'Update invoice details',
    // Back to the invoice page, named as that page is titled ("Invoice INV-001").
    backButton: { label: `Back to ${invoicePageTitle(invoice.invoice_number)}`, href: backHref },
  }

  return (
    <PageLayout {...layoutProps}>
      {error && <Alert tone="danger">{error}</Alert>}

      <form onSubmit={handleSubmit} className="space-y-6">
        <Card>
          <CardHeader title="Invoice Details" subtitle={invoice.invoice_number} />
          <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select
                value={vendorId}
                onChange={(e) => setVendorId(e.target.value)}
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

            <Field label="Reference">
              <Input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="PO number or reference"
              />
            </Field>

            <Field label="Invoice Date" required>
              <Input
                type="date"
                value={invoiceDate}
                onChange={(e) => setInvoiceDate(e.target.value)}
                required
              />
            </Field>

            <Field label="Due Date" required>
              <Input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                required
              />
            </Field>
          </CardBody>
        </Card>

        <LineItemsEditor
          items={lineItems}
          onChange={setLineItems}
          catalogItems={catalogItems}
          lineTotals={invoiceTotals.lineBreakdown.map((line) => line.total)}
        />

        <Card>
          <CardHeader title="Additional Details" />
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Invoice Discount (%)">
                <Input
                  type="number"
                  value={invoiceDiscountPercentage}
                  onChange={(e) => setInvoiceDiscountPercentage(parseFloat(e.target.value) || 0)}
                  step="0.01"
                  min="0"
                  max="100"
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Notes (visible on invoice)">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                  placeholder="Any notes for the customer..."
                />
              </Field>

              <Field label="Internal Notes">
                <Textarea
                  value={internalNotes}
                  onChange={(e) => setInternalNotes(e.target.value)}
                  rows={3}
                  placeholder="Internal notes (not shown on invoice)..."
                />
              </Field>
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Summary" />
          <CardBody className="space-y-2">
            <div className="flex justify-between">
              <span>Subtotal</span>
              <span>£{invoiceTotals.subtotalBeforeInvoiceDiscount.toFixed(2)}</span>
            </div>
            {invoiceTotals.invoiceDiscountAmount > 0 && (
              <div className="flex justify-between text-danger-fg">
                <span>Invoice Discount ({invoiceDiscountPercentage}%)</span>
                <span>-£{invoiceTotals.invoiceDiscountAmount.toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span>VAT</span>
              <span>£{invoiceTotals.vatAmount.toFixed(2)}</span>
            </div>
            <div className="flex justify-between border-t border-border pt-2 text-lg font-semibold">
              <span>Total</span>
              <span>£{invoiceTotals.totalAmount.toFixed(2)}</span>
            </div>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={backHref} variant="secondary" disabled={submitting}>
            Cancel
          </LinkButton>
          <Button variant="primary"
            type="submit"
            disabled={submitting || !canEditInvoice}
            loading={submitting}
            leftIcon={<Icon name="save" size={16} />}
          >
            Save Changes
          </Button>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
