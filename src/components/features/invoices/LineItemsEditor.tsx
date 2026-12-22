'use client'

import { useState } from 'react'
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  Empty,
  Field,
  Icon,
  IconButton,
  Input,
  Modal,
  Select,
} from '@/ds'
import type { LineItemCatalogItem } from '@/types/invoices'
import { ALLOWED_VAT_RATES } from '@/lib/invoices/line-item-validation'

/** One line as the invoice, quote and recurring invoice forms edit it. */
export interface EditableLineItem {
  /** A key for the list only; never sent to the server. */
  id: string
  catalog_item_id?: string
  description: string
  quantity: number
  unit_price: number
  discount_percentage: number
  vat_rate: number
}

export function newLineItem(overrides: Partial<EditableLineItem> = {}): EditableLineItem {
  return {
    id: typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()),
    description: '',
    quantity: 1,
    unit_price: 0,
    discount_percentage: 0,
    vat_rate: 20,
    ...overrides,
  }
}

export function lineItemFromCatalog(item: LineItemCatalogItem): EditableLineItem {
  return newLineItem({
    catalog_item_id: item.id,
    description: item.description || item.name,
    unit_price: item.default_price,
    vat_rate: item.default_vat_rate,
  })
}

/** The lines as the server actions take them (the form's list key left off). */
export function toLineItemPayload(items: EditableLineItem[]) {
  return items.map((item) => ({
    catalog_item_id: item.catalog_item_id,
    description: item.description,
    quantity: item.quantity,
    unit_price: item.unit_price,
    discount_percentage: item.discount_percentage,
    vat_rate: item.vat_rate,
  }))
}

interface LineItemsEditorProps {
  items: EditableLineItem[]
  onChange: (items: EditableLineItem[]) => void
  /** Offered through "Add from Catalog" when there are any. */
  catalogItems?: LineItemCatalogItem[]
  /** Each line's total after discounts and VAT, from calculateInvoiceTotals().lineBreakdown. */
  lineTotals?: number[]
  /** The fewest lines the form allows: the remove button is hidden at this count. */
  minItems?: number
  title?: string
}

/**
 * The line items card shared by the invoice, quote and recurring invoice forms: one card per
 * line (description, quantity, unit price, discount, VAT, remove, line total), "Add Line Item",
 * and "Add from Catalog". VAT is a choice of the rates the server accepts, so a line cannot be
 * saved with a rate that would be refused.
 */
export function LineItemsEditor({
  items,
  onChange,
  catalogItems = [],
  lineTotals,
  minItems = 0,
  title = 'Line Items',
}: LineItemsEditorProps) {
  const [catalogOpen, setCatalogOpen] = useState(false)

  function update(id: string, updates: Partial<EditableLineItem>) {
    onChange(items.map((item) => (item.id === id ? { ...item, ...updates } : item)))
  }

  function remove(id: string) {
    onChange(items.filter((item) => item.id !== id))
  }

  function vatOptions(current: number) {
    const rates: number[] = [...ALLOWED_VAT_RATES]
    // An older line saved at another rate still shows what it holds; the server will ask for
    // one of the allowed rates when it is saved.
    if (!rates.includes(current)) rates.push(current)
    return rates
  }

  return (
    <>
      <Card>
        <CardHeader
          title={title}
          action={
            <div className="flex flex-wrap gap-2">
              {catalogItems.length > 0 && (
                <Button type="button" variant="secondary" size="sm" onClick={() => setCatalogOpen(true)}>
                  Add from Catalog
                </Button>
              )}
              <Button
                variant="secondary"
                type="button"
                onClick={() => onChange([...items, newLineItem()])}
                leftIcon={<Icon name="plus" size={16} />}
                size="sm"
              >
                Add Line Item
              </Button>
            </div>
          }
        />
        <CardBody>
          {items.length === 0 ? (
            <Empty size="sm" title="No line items yet" description='Click "Add Line Item" to begin.' />
          ) : (
            <div className="space-y-4">
              {items.map((item, index) => (
                <Card key={item.id}>
                  <CardBody>
                    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                      <div className="lg:col-span-5">
                        <Field label="Description" required>
                          <Input
                            type="text"
                            value={item.description}
                            onChange={(e) => update(item.id, { description: e.target.value })}
                            placeholder="Item description"
                            required
                          />
                        </Field>
                      </div>
                      <div className="lg:col-span-2">
                        <Field label="Quantity" required>
                          <Input
                            type="number"
                            value={item.quantity}
                            onChange={(e) => update(item.id, { quantity: parseFloat(e.target.value) || 0 })}
                            min="0.001"
                            step="0.001"
                            required
                          />
                        </Field>
                      </div>
                      <div className="lg:col-span-2">
                        <Field label="Unit Price (£)" required>
                          <Input
                            type="number"
                            value={item.unit_price}
                            onChange={(e) => update(item.id, { unit_price: parseFloat(e.target.value) || 0 })}
                            min="0"
                            step="0.01"
                            required
                          />
                        </Field>
                      </div>
                      <div className="lg:col-span-1">
                        <Field label="Disc %">
                          <Input
                            type="number"
                            value={item.discount_percentage}
                            onChange={(e) => update(item.id, { discount_percentage: parseFloat(e.target.value) || 0 })}
                            min="0"
                            max="100"
                            step="0.01"
                          />
                        </Field>
                      </div>
                      <div className="lg:col-span-1">
                        <Field label="VAT %">
                          <Select
                            value={String(item.vat_rate)}
                            onChange={(e) => update(item.id, { vat_rate: parseFloat(e.target.value) || 0 })}
                          >
                            {vatOptions(item.vat_rate).map((rate) => (
                              <option key={rate} value={String(rate)}>
                                {rate}%
                              </option>
                            ))}
                          </Select>
                        </Field>
                      </div>
                      <div className="flex items-end lg:col-span-1">
                        {items.length > minItems && (
                          <IconButton
                            type="button"
                            onClick={() => remove(item.id)}
                            variant="ghost"
                            label="Remove line item"
                            icon={<Icon name="trash" size={16} className="text-danger" />}
                          />
                        )}
                      </div>
                    </div>

                    {lineTotals && (
                      <div className="mt-3 flex items-center justify-between border-t border-border pt-3">
                        <span className="text-sm text-text-muted">Line Total:</span>
                        <span className="font-semibold">£{(lineTotals[index] ?? 0).toFixed(2)}</span>
                      </div>
                    )}
                  </CardBody>
                </Card>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      <Modal open={catalogOpen} onClose={() => setCatalogOpen(false)} title="Add from Catalog" width="lg">
        {catalogItems.length > 0 ? (
          <Card padding="none">
            <div className="max-h-96 divide-y divide-border overflow-y-auto">
              {catalogItems.map((item) => (
                <div key={item.id} className="flex items-start justify-between gap-3 p-3">
                  <div className="min-w-0">
                    <div className="font-medium text-text">{item.name}</div>
                    {item.description && <div className="mt-0.5 text-sm text-text-muted">{item.description}</div>}
                    <div className="mt-2 text-xs text-text-muted">
                      £{Number(item.default_price).toFixed(2)} • VAT {item.default_vat_rate}%
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label={`Add ${item.name}`}
                    onClick={() => {
                      onChange([...items, lineItemFromCatalog(item)])
                      setCatalogOpen(false)
                    }}
                  >
                    Add
                  </Button>
                </div>
              ))}
            </div>
          </Card>
        ) : (
          <Empty size="sm" title="No catalog items yet" description="Add items on the Catalog tab to pick them here." />
        )}
      </Modal>
    </>
  )
}
