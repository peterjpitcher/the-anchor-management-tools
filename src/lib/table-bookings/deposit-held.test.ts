import { describe, expect, it } from 'vitest'
import { depositHeldFromRefunds, depositHeldGbp } from './deposit-held'

describe('depositHeldGbp', () => {
  it('is the captured deposit less completed refunds for a part-refunded deposit', () => {
    expect(depositHeldGbp({ payment_status: 'partial_refund', deposit_amount_locked: 80 }, 20)).toBe(60)
  })

  it('is the whole captured deposit when nothing has gone back', () => {
    expect(depositHeldGbp({ payment_status: 'completed', deposit_amount_locked: '70.00' }, 0)).toBe(70)
  })

  it('falls back to the quoted amount for an older row with no locked figure', () => {
    expect(depositHeldGbp({ payment_status: 'completed', deposit_amount_locked: null, deposit_amount: 50 }, 0)).toBe(50)
  })

  it('is 0 once refunded, and never below 0', () => {
    expect(depositHeldGbp({ payment_status: 'refunded', deposit_amount_locked: 70 }, 70)).toBe(0)
    expect(depositHeldGbp({ payment_status: 'partial_refund', deposit_amount_locked: 70 }, 90)).toBe(0)
  })

  it('is null when no deposit is held, or the refunds are unknown', () => {
    expect(depositHeldGbp({ payment_status: 'pending', deposit_amount_locked: 70 }, 0)).toBeNull()
    expect(depositHeldGbp({ payment_status: null, deposit_amount: 70 }, 0)).toBeNull()
    expect(depositHeldGbp({ payment_status: 'completed', deposit_amount_locked: 70 }, null)).toBeNull()
  })

  it('reads a booking from the loaded refunds map, unknown when the map could not load', () => {
    const refunds = new Map([['b1', 10]])
    expect(depositHeldFromRefunds({ id: 'b1', payment_status: 'partial_refund', deposit_amount_locked: 70 }, refunds)).toBe(60)
    expect(depositHeldFromRefunds({ id: 'b2', payment_status: 'completed', deposit_amount_locked: 70 }, refunds)).toBe(70)
    expect(depositHeldFromRefunds({ id: 'b1', payment_status: 'completed', deposit_amount_locked: 70 }, null)).toBeNull()
  })
})
