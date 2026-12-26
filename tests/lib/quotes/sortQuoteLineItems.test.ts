import { describe, expect, it } from 'vitest'
import { sortQuoteLineItems } from '@/lib/quotes/line-items'

describe('sortQuoteLineItems', () => {
  it('orders lines by display_order, whatever order the database returned them in', () => {
    const lines = [
      { id: 'c', description: 'Third', display_order: 3, created_at: '2026-12-26T10:00:00Z' },
      { id: 'a', description: 'First', display_order: 1, created_at: '2026-12-26T10:00:00Z' },
      { id: 'b', description: 'Second', display_order: 2, created_at: '2026-12-26T10:00:00Z' },
    ]
    expect(sortQuoteLineItems(lines).map((l) => l.description)).toEqual(['First', 'Second', 'Third'])
    expect(lines[0].description).toBe('Third') // the input is left alone
  })

  it('falls back to created_at, then id, when the order is level', () => {
    const lines = [
      { id: 'z', created_at: '2026-01-02T00:00:00Z' },
      { id: 'b', created_at: '2026-01-01T00:00:00Z' },
      { id: 'a', created_at: '2026-01-01T00:00:00Z' },
    ]
    expect(sortQuoteLineItems(lines).map((l) => l.id)).toEqual(['a', 'b', 'z'])
  })

  it('copes with no lines', () => {
    expect(sortQuoteLineItems(undefined)).toEqual([])
    expect(sortQuoteLineItems(null)).toEqual([])
  })
})
