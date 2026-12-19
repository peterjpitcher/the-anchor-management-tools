'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { createQuote, updateQuote } from '@/app/actions/quotes'
import type { InvoiceVendor, InvoiceLineItemInput, LineItemCatalogItem, QuoteWithDetails } from '@/types/invoices'
import {
  PageLayout,
  Icon,
  Card,
  CardHeader,
  CardBody,
  Button,
  IconButton,
  LinkButton,
  Input,
  Select,
  Textarea,
  Field,
  Alert,
  Empty,
  Dropdown,
  FormFooter,
  toast,
} from '@/ds'
import { calculateInvoiceTotals } from '@/lib/invoiceCalculations'
import { getTodayIsoDate, getLocalIsoDateDaysAhead } from '@/lib/dateUtils'

interface LineItem extends InvoiceLineItemInput {
  /** Client-only key so React keeps each row's inputs when rows are removed. */
  id: string
}

type QuoteFormProps = {
  vendors: InvoiceVendor[]
  catalogItems: LineItemCatalogItem[]
  /** The quote being edited. Leave out to create a new quote. */
  quote?: QuoteWithDetails
  /** A load problem the server page met (vendors or catalogue), shown above the form. */
  loadError?: string | null
  title: string
  subtitle: string
  backButton: { label: string; href: string }
}

function blankLine(): LineItem {
  return {
    id: crypto.randomUUID(),
    catalog_item_id: undefined,
    description: '',
    quantity: 1,
    unit_price: 0,
    discount_percentage: 0,
    vat_rate: 20,
  }
}

function initialLines(quote: QuoteWithDetails | undefined): LineItem[] {
  if (!quote) return []
  const lines = (quote.line_items || []).map((item) => ({
    id: item.id || crypto.randomUUID(),
    catalog_item_id: item.catalog_item_id,
    description: item.description,
    quantity: Number(item.quantity) || 0,
    unit_price: Number(item.unit_price) || 0,
    discount_percentage: Number(item.discount_percentage) || 0,
    vat_rate: Number(item.vat_rate) || 0,
  }))
  return lines.length > 0 ? lines : [blankLine()]
}

function formatMoney(value: number): string {
  return `£${value.toFixed(2)}`
}

/**
 * The quote form used by New Quote and Edit Quote. The server page checks permission and loads
 * the vendors, the catalogue and (for edit) the quote. Totals come from calculateInvoiceTotals,
 * the same function the server saves with, so the summary here matches the saved quote.
 */
export default function QuoteForm({
  vendors,
  catalogItems,
  quote,
  loadError = null,
  title,
  subtitle,
  backButton,
}: QuoteFormProps) {
  const router = useRouter()
  const isEdit = Boolean(quote)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(loadError)

  const [vendorId, setVendorId] = useState(quote?.vendor_id || '')
  const [quoteDate, setQuoteDate] = useState(quote?.quote_date || getTodayIsoDate())
  const [validUntil, setValidUntil] = useState(quote?.valid_until || getLocalIsoDateDaysAhead(30))
  const [reference, setReference] = useState(quote?.reference || '')
  const [quoteDiscountPercentage, setQuoteDiscountPercentage] = useState(Number(quote?.quote_discount_percentage) || 0)
  const [notes, setNotes] = useState(quote?.notes || '')
  const [internalNotes, setInternalNotes] = useState(quote?.internal_notes || '')
  const [lineItems, setLineItems] = useState<LineItem[]>(() => initialLines(quote))

  function addLineItem() {
    setLineItems((current) => [...current, blankLine()])
  }

  function addFromCatalog(catalogItem: LineItemCatalogItem) {
    setLineItems((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        catalog_item_id: catalogItem.id,
        description: catalogItem.description,
        quantity: 1,
        unit_price: catalogItem.default_price,
        discount_percentage: 0,
        vat_rate: catalogItem.default_vat_rate,
      },
    ])
  }

  function updateLineItem(id: string, updates: Partial<LineItem>) {
    setLineItems((current) => current.map((item) => (item.id === id ? { ...item, ...updates } : item)))
  }

  function removeLineItem(id: string) {
    setLineItems((current) => current.filter((item) => item.id !== id))
  }

  const totals = calculateInvoiceTotals(lineItems, quoteDiscountPercentage)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!vendorId) {
      setError('Please select a vendor')
      return
    }
    if (lineItems.length === 0) {
      setError('Please add at least one line item')
      return
    }
    const hasInvalidItems = lineItems.some(
      (item) => !item.description.trim() || item.quantity <= 0 || item.unit_price < 0
    )
    if (hasInvalidItems) {
      setError('Please fill in all line items with valid values')
      return
    }

    setSubmitting(true)
    setError(null)

    try {
      const formData = new FormData()
      if (quote) formData.append('quote_id', quote.id)
      formData.append('vendor_id', vendorId)
      formData.append('quote_date', quoteDate)
      formData.append('valid_until', validUntil)
      formData.append('reference', reference)
      formData.append('quote_discount_percentage', quoteDiscountPercentage.toString())
      formData.append('notes', notes)
      formData.append('internal_notes', internalNotes)

      const lineItemsData: InvoiceLineItemInput[] = lineItems.map((item) => ({
        catalog_item_id: item.catalog_item_id,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_percentage: item.discount_percentage,
        vat_rate: item.vat_rate,
      }))
      formData.append('line_items', JSON.stringify(lineItemsData))

      if (quote) {
        const result = await updateQuote(formData)
        if (result.error) throw new Error(result.error)
        toast.success('Quote updated successfully')
        router.push(`/quotes/${quote.id}`)
      } else {
        const result = await createQuote(formData)
        if (result.error) throw new Error(result.error)
        toast.success('Quote created successfully')
        router.push(`/quotes/${result.quote?.id}`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : isEdit ? 'Failed to update quote' : 'Failed to create quote')
      toast.error(isEdit ? 'Failed to update quote' : 'Failed to create quote')
      setSubmitting(false)
    }
  }

  return (
    <PageLayout title={title} subtitle={subtitle} backButton={backButton}>
      {error && (
        <Alert tone="danger" title="Error">{error}</Alert>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        <Card>
          <CardHeader title="Quote Details" subtitle={quote?.quote_number} />
          <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Vendor" required>
              <Select value={vendorId} onChange={(e) => setVendorId(e.target.value)} required>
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

            <Field label="Quote Date" required>
              <Input type="date" value={quoteDate} onChange={(e) => setQuoteDate(e.target.value)} required />
            </Field>

            <Field label="Valid Until" required>
              <Input type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} required />
            </Field>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Line Items"
            action={
              <div className="flex gap-2">
                {catalogItems.length > 0 && (
                  <Dropdown
                    trigger={
                      <Button type="button" variant="secondary" size="sm">
                        Add from Catalog
                      </Button>
                    }
                    items={catalogItems.map((item) => ({
                      key: item.id,
                      label: (
                        <div>
                          <div className="font-medium">{item.name}</div>
                          <div className="text-sm text-text-muted">{item.description}</div>
                          <div className="text-sm mt-1">
                            £{Number(item.default_price).toFixed(2)} • VAT {item.default_vat_rate}%
                          </div>
                        </div>
                      ),
                      onClick: () => addFromCatalog(item),
                    }))}
                  />
                )}
                <Button variant="secondary" type="button" onClick={addLineItem} leftIcon={<Icon name="plus" size={16} />} size="sm">
                  Add Line Item
                </Button>
              </div>
            }
          />
          <CardBody>
            {lineItems.length === 0 ? (
              <Empty size="sm" title="No line items yet" description='Click "Add Line Item" to begin.' />
            ) : (
              <div className="space-y-4">
                {lineItems.map((item, index) => (
                  <Card key={item.id}>
                    <CardBody>
                      <div className="grid grid-cols-12 gap-4">
                        <div className="col-span-12 md:col-span-5">
                          <Field label="Description" required>
                            <Input
                              type="text"
                              value={item.description}
                              onChange={(e) => updateLineItem(item.id, { description: e.target.value })}
                              placeholder="Item description"
                              required
                            />
                          </Field>
                        </div>

                        <div className="col-span-12 md:col-span-2">
                          <Field label="Quantity" required>
                            <Input
                              type="number"
                              value={item.quantity}
                              onChange={(e) => updateLineItem(item.id, { quantity: parseFloat(e.target.value) || 0 })}
                              min="0.001"
                              step="0.001"
                              required
                            />
                          </Field>
                        </div>

                        <div className="col-span-12 md:col-span-2">
                          <Field label="Unit Price (£)" required>
                            <Input
                              type="number"
                              value={item.unit_price}
                              onChange={(e) => updateLineItem(item.id, { unit_price: parseFloat(e.target.value) || 0 })}
                              min="0"
                              step="0.01"
                              required
                            />
                          </Field>
                        </div>

                        <div className="col-span-12 md:col-span-1">
                          <Field label="Disc %">
                            <Input
                              type="number"
                              value={item.discount_percentage}
                              onChange={(e) => updateLineItem(item.id, { discount_percentage: parseFloat(e.target.value) || 0 })}
                              min="0"
                              max="100"
                              step="0.01"
                            />
                          </Field>
                        </div>

                        <div className="col-span-12 md:col-span-1">
                          <Field label="VAT %">
                            <Input
                              type="number"
                              value={item.vat_rate}
                              onChange={(e) => updateLineItem(item.id, { vat_rate: parseFloat(e.target.value) || 0 })}
                              min="0"
                              max="100"
                              step="0.01"
                            />
                          </Field>
                        </div>

                        <div className="col-span-12 flex items-end md:col-span-1">
                          <IconButton
                            type="button"
                            onClick={() => removeLineItem(item.id)}
                            variant="ghost"
                            size="sm"
                            label="Remove line item"
                            icon={<Icon name="trash" size={16} className="text-danger" />}
                          />
                        </div>
                      </div>

                      <div className="mt-2 text-right text-sm text-text-muted">
                        Line Total: {formatMoney(totals.lineBreakdown[index]?.total ?? 0)}
                      </div>
                    </CardBody>
                  </Card>
                ))}
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Quote Summary" />
          <CardBody className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div className="space-y-4">
              <Field label="Quote Discount (%)" hint="Applied to subtotal after line item discounts">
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

              <Field label="Internal Notes (not visible on quote)">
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
                  <span className="font-medium" data-testid="quote-subtotal">{formatMoney(totals.subtotalBeforeInvoiceDiscount)}</span>
                </div>
                {totals.invoiceDiscountAmount > 0 && (
                  <div className="flex justify-between text-success-fg">
                    <span>Quote Discount ({quoteDiscountPercentage}%):</span>
                    <span>-{formatMoney(totals.invoiceDiscountAmount)}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span>VAT:</span>
                  <span className="font-medium" data-testid="quote-vat">{formatMoney(totals.vatAmount)}</span>
                </div>
                <div className="border-t border-border pt-2">
                  <div className="flex justify-between text-base font-semibold sm:text-lg">
                    <span>Total:</span>
                    <span data-testid="quote-total">{formatMoney(totals.totalAmount)}</span>
                  </div>
                </div>
              </CardBody>
            </Card>
          </CardBody>
        </Card>

        <FormFooter>
          <LinkButton href={backButton.href} variant="secondary" disabled={submitting}>
            Cancel
          </LinkButton>
          <Button variant="primary" type="submit" disabled={submitting || lineItems.length === 0} loading={submitting}>
            {isEdit ? 'Save Changes' : 'Create Quote'}
          </Button>
        </FormFooter>
      </form>
    </PageLayout>
  )
}
