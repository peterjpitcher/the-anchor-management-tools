import { describe, expect, it } from 'vitest'
import { parseQuoteLineItems } from '@/lib/quotes/line-items'

const good = {
  catalog_item_id: '',
  description: '  Design work  ',
  quantity: 2,
  unit_price: 75,
  discount_percentage: 10,
  vat_rate: 20,
}

function parse(items: unknown) {
  return parseQuoteLineItems(JSON.stringify(items))
}

describe('parseQuoteLineItems', () => {
  it('accepts a valid line, trims the description and drops an empty catalogue id', () => {
    expect(parse([good])).toEqual({
      lineItems: [
        { catalog_item_id: undefined, description: 'Design work', quantity: 2, unit_price: 75, discount_percentage: 10, vat_rate: 20 },
      ],
    })
  })

  it('accepts numbers sent as strings and defaults a missing discount and VAT to zero', () => {
    const result = parse([{ description: 'Hours', quantity: '1.5', unit_price: '60' }])
    expect(result.lineItems?.[0]).toMatchObject({ quantity: 1.5, unit_price: 60, discount_percentage: 0, vat_rate: 0 })
  })

  it.each([
    [{ ...good, quantity: -1 }, 'Quantity must be more than 0'],
    [{ ...good, quantity: 0 }, 'Quantity must be more than 0'],
    [{ ...good, unit_price: -5 }, 'Unit price cannot be negative'],
    [{ ...good, description: '   ' }, 'Each line item needs a description'],
    [{ ...good, discount_percentage: 150 }, 'Discount cannot be more than 100%'],
    [{ ...good, discount_percentage: -1 }, 'Discount cannot be negative'],
    [{ ...good, vat_rate: 120 }, 'VAT rate cannot be more than 100%'],
    [{ ...good, vat_rate: -20 }, 'VAT rate cannot be negative'],
    [{ ...good, quantity: 'abc' }, 'Quantity must be a number'],
  ])('refuses %o', (item, message) => {
    expect(parse([item])).toEqual({ error: message })
  })

  it('names the line when one of several is wrong', () => {
    expect(parse([good, { ...good, unit_price: -1 }])).toEqual({ error: 'Line 2: Unit price cannot be negative' })
  })

  it('refuses missing, malformed and empty line item data', () => {
    expect(parseQuoteLineItems(null)).toEqual({ error: 'Line items are required' })
    expect(parseQuoteLineItems('{not json')).toEqual({ error: 'Invalid line items data' })
    expect(parse([])).toEqual({ error: 'At least one line item is required' })
    expect(parse({ description: 'x' })).toEqual({ error: 'Invalid line items data' })
  })
})
