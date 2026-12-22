import { describe, expect, it } from 'vitest'
import { isOnOrAfter, parseLineItems } from '@/lib/invoices/line-item-validation'

const good = { description: 'Consultancy', quantity: 2, unit_price: 99.5, discount_percentage: 0, vat_rate: 20 }

describe('parseLineItems', () => {
  it('accepts and normalises good lines from a JSON string', () => {
    const result = parseLineItems(JSON.stringify([{ ...good, quantity: '1.5', catalog_item_id: '' }]))
    expect(result).toEqual({
      success: true,
      lineItems: [{ catalog_item_id: undefined, description: 'Consultancy', quantity: 1.5, unit_price: 99.5, discount_percentage: 0, vat_rate: 20 }],
    })
  })

  it.each([
    [{ quantity: 0 }, 'Line 1: Quantity must be greater than zero'],
    [{ quantity: -1 }, 'Line 1: Quantity must be greater than zero'],
    [{ unit_price: -0.01 }, 'Line 1: Unit price cannot be negative'],
    [{ unit_price: 1.005 }, 'Line 1: Unit price must be in pounds and pence (at most 2 decimal places)'],
    [{ discount_percentage: 101 }, 'Line 1: Line discount must be between 0 and 100%'],
    [{ vat_rate: 17.5 }, 'Line 1: VAT rate must be one of 0%, 5%, 20%'],
    [{ description: '   ' }, 'Line 1: Every line needs a description'],
  ])('refuses %o', (patch, message) => {
    expect(parseLineItems([{ ...good, ...patch }])).toEqual({ success: false, error: message })
  })

  it('refuses no lines, missing lines and broken JSON', () => {
    expect(parseLineItems('[]')).toEqual({ success: false, error: 'At least one line item is required' })
    expect(parseLineItems(null)).toEqual({ success: false, error: 'Line items are required' })
    expect(parseLineItems('{not json')).toEqual({ success: false, error: 'Invalid line items data' })
  })

  it('names the line that is wrong', () => {
    const result = parseLineItems([good, { ...good, vat_rate: 7 }])
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/^Line 2:/) })
  })
})

describe('isOnOrAfter', () => {
  it('compares ISO dates', () => {
    expect(isOnOrAfter('2026-12-19', '2026-12-19')).toBe(true)
    expect(isOnOrAfter('2026-12-18', '2026-12-19')).toBe(false)
  })
})
