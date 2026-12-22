'use client'

import { useState, useEffect, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { createInvoice } from '@/app/actions/invoices'
import {
  PageLayout,
  Button,
  LinkButton,
  Field,
  Input,
  Select,
  Textarea,
  Card,
  CardHeader,
  CardBody,
  Alert,
  FormFooter,
  toast,
} from '@/ds'
import { getTodayIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
import type { InvoiceVendor } from '@/types/invoices'
import type { LineItemCatalogItem } from '@/types/invoices'
import { LineItemsEditor, toLineItemPayload, type EditableLineItem } from '@/components/features/invoices/LineItemsEditor'
import { usePermissions } from '@/contexts/PermissionContext'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import { DEFAULT_PAYMENT_TERMS_DAYS } from '@/lib/vendors/paymentTerms'
import { BACK_TO_INVOICES } from '../_shared/nav'

type CreateInvoiceActionResult = Awaited<ReturnType<typeof createInvoice>>

interface NewInvoiceClientProps {
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
  /** Set when the server could not load the vendors or the catalogue. */
  loadError: string | null
}

/**
 * The New Invoice form. The page checks the create permission and loads the vendors and the
 * catalogue on the server, so the form is ready on first paint.
 */
export default function NewInvoiceClient({ vendors, catalogItems, loadError }: NewInvoiceClientProps) {
  const router = useRouter()
  const { hasPermission, loading: permissionsLoading } = usePermissions()
  // The server has already checked create before rendering this form.
  const canCreate = permissionsLoading || hasPermission('invoices', 'create')
  const [loading, setLoading] = useState(false)
  const [vendorId, setVendorId] = useState('')
  const [invoiceDate, setInvoiceDate] = useState(getTodayIsoDate())
  const [dueDate, setDueDate] = useState('')
  const [reference, setReference] = useState('')
  const [lineItems, setLineItems] = useState<EditableLineItem[]>([])
  const [invoiceDiscountPercentage, setInvoiceDiscountPercentage] = useState(0)
  const [notes, setNotes] = useState('')
  const [internalNotes, setInternalNotes] = useState('')
  const [error, setError] = useState<string | null>(loadError)

  useEffect(() => {
    if (!invoiceDate || !vendors.length || !vendorId) {
      return
    }

    const vendor = vendors.find((v) => v.id === vendorId)
    // Net-7 is the house default; a customer given longer carries their own terms.
    const paymentTerms = vendor?.payment_terms ?? DEFAULT_PAYMENT_TERMS_DAYS

    const baseDate = new Date(invoiceDate)
    if (Number.isNaN(baseDate.getTime())) {
      return
    }

    const dueDateCandidate = new Date(baseDate)
    dueDateCandidate.setDate(dueDateCandidate.getDate() + paymentTerms)
    setDueDate(toLocalIsoDate(dueDateCandidate))
  }, [invoiceDate, vendorId, vendors])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canCreate) {
      toast.error('You do not have permission to create invoices')
      return
    }
    if (!vendorId || lineItems.length === 0) {
      setError('Please select a vendor and add at least one line item')
      return
    }

    setLoading(true)
    setError(null)

    try {
      const formData = new FormData()
      formData.append('vendor_id', vendorId)
      formData.append('invoice_date', invoiceDate)
      formData.append('due_date', dueDate)
      formData.append('reference', reference)
      formData.append('invoice_discount_percentage', invoiceDiscountPercentage.toString())
      formData.append('notes', notes)
      formData.append('internal_notes', internalNotes)
      
      formData.append('line_items', JSON.stringify(toLineItemPayload(lineItems)))

      const result = await createInvoice(formData) as CreateInvoiceActionResult

      if ('error' in result && result.error) {
        throw new Error(result.error)
      }

      if (!('success' in result) || !result.success || !('invoice' in result) || !result.invoice) {
        throw new Error('Failed to create invoice')
      }

      toast.success('Invoice created successfully')
      router.push(`/invoices/${result.invoice.id}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create invoice')
      setLoading(false)
    }
  }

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

  const layoutProps = {
    title: 'New Invoice',
    subtitle: 'Create a new invoice',
    backButton: BACK_TO_INVOICES,
  }

  return (
    <PageLayout {...layoutProps}>
      {error && (
        <Alert tone="danger">{error}</Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        <Card>
          <CardHeader title="Invoice Details" />
          <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select
                value={vendorId}
                onChange={(e) => {
                  const value = e.target.value
                  setVendorId(value)
                  if (!value) {
                    setDueDate('')
                  }
                }}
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
          <CardHeader title="Invoice Summary" />
          <CardBody className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <div className="space-y-4">
              <Field label="Invoice Discount (%)">
                <Input
                  type="number"
                  value={invoiceDiscountPercentage}
                  onChange={(e) => setInvoiceDiscountPercentage(parseFloat(e.target.value) || 0)}
                  min="0"
                  max="100"
                  step="0.01"
                />
              </Field>

              <Field label="Notes (visible on invoice)">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                  placeholder="Payment terms, special instructions, etc."
                />
              </Field>

              <Field label="Internal Notes">
                <Textarea
                  value={internalNotes}
                  onChange={(e) => setInternalNotes(e.target.value)}
                  rows={3}
                  placeholder="Private notes about this invoice"
                />
              </Field>
            </div>

            <Card variant="secondary">
              <CardHeader title="Summary" />
              <CardBody className="space-y-2">
                <div className="flex justify-between">
                  <span>Subtotal:</span>
                  <span className="font-medium">
                    £{invoiceTotals.subtotalBeforeInvoiceDiscount.toFixed(2)}
                  </span>
                </div>
                {invoiceTotals.invoiceDiscountAmount > 0 && (
                  <div className="flex justify-between text-success-fg">
                    <span>Discount:</span>
                    <span>-£{invoiceTotals.invoiceDiscountAmount.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span>VAT:</span>
                  <span className="font-medium">£{invoiceTotals.vatAmount.toFixed(2)}</span>
                </div>
                <div className="border-t border-border pt-2">
                  <div className="flex justify-between text-lg font-semibold">
                    <span>Total:</span>
                    <span>£{invoiceTotals.totalAmount.toFixed(2)}</span>
                  </div>
                </div>
              </CardBody>
            </Card>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={BACK_TO_INVOICES.href} variant="secondary">
            Cancel
          </LinkButton>
          <Button variant="primary"
            type="submit"
            disabled={loading || lineItems.length === 0 || !canCreate}
            loading={loading}
          >
            Create Invoice
          </Button>
        </FormFooter>
      </form>

    </PageLayout>
  )
}
