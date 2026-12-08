import { describe, it, expect } from 'vitest'

import { tillEventLabel, tillEventNote, tillOrderLabel } from '../till-events'

describe('tillOrderLabel', () => {
  it('reads the order number out of a till reference', () => {
    expect(tillOrderLabel('till:123:aaaaaaaa-0000-4000-8000-00000000000a')).toBe('Till order 123')
  })

  it('is null for any other reference or none', () => {
    expect(tillOrderLabel('TAB-4471')).toBeNull()
    expect(tillOrderLabel('')).toBeNull()
    expect(tillOrderLabel(null)).toBeNull()
    expect(tillOrderLabel('till::x')).toBeNull()
  })
})

describe('tillEventNote', () => {
  const ref = 'till:7:aaaaaaaa-0000-4000-8000-00000000000a'

  it('names the till order on a redeem', () => {
    expect(tillEventNote({ action: 'redeemed', detail: { transaction_ref: ref } })).toBe('Till order 7')
  })

  it('says Put back by the till on a till undo, with the order', () => {
    expect(tillEventNote({ action: 'undo_redeem', detail: { channel: 'till', transaction_ref: ref } })).toBe(
      'Put back by the till (Till order 7)'
    )
    expect(tillEventNote({ action: 'undo_redeem', detail: { channel: 'till' } })).toBe('Put back by the till')
  })

  it('says nothing for an iPad undo or an event with no detail', () => {
    expect(tillEventNote({ action: 'undo_redeem', detail: { require_recent: true } })).toBeNull()
    expect(tillEventNote({ action: 'issued', detail: null })).toBeNull()
    expect(tillEventNote({ action: 'redeemed', detail: { transaction_ref: 'TAB-1' } })).toBeNull()
  })
})

describe('the till changing the discount given (Peter, 8 December 2026)', () => {
  const ref = 'till:7:aaaaaaaa-0000-4000-8000-00000000000a'
  const change = {
    action: 'edited' as const,
    detail: {
      channel: 'till',
      transaction_ref: ref,
      before: { redeemed_value_pence: 1000 },
      after: { redeemed_value_pence: 600 },
    },
  }

  it('heads the entry as a discount change by the till', () => {
    expect(tillEventLabel(change)).toBe('Discount changed by the till')
  })

  it('notes the amounts before and after and the till order', () => {
    expect(tillEventNote(change)).toBe('£10.00 to £6.00 (Till order 7)')
  })

  it('notes the new amount alone when none was recorded before', () => {
    expect(tillEventNote({ ...change, detail: { ...change.detail, before: { redeemed_value_pence: null } } })).toBe(
      'now £6.00 (Till order 7)'
    )
  })

  it('leaves an edit made in the management app as it was', () => {
    const edit = { action: 'edited' as const, detail: { reason: 'Typo', before: {}, after: {} } }
    expect(tillEventLabel(edit)).toBeNull()
    expect(tillEventNote(edit)).toBeNull()
  })
})
