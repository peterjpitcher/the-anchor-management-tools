import { describe, expect, it } from 'vitest'

import { hasUnpaidRequiredDeposit } from '@/lib/foh/bookings'

describe('FOH booking deposit guards', () => {
  it('does not block seating for confirmed under-7 bookings with stale pending payment state', () => {
    expect(
      hasUnpaidRequiredDeposit({
        status: 'confirmed',
        payment_status: 'pending',
        deposit_waived: false,
        party_size: 6,
        committed_party_size: 6,
        paypal_deposit_capture_id: null,
      }),
    ).toBe(false)
  })

  it('blocks seating for 7+ bookings that still owe the required deposit', () => {
    expect(
      hasUnpaidRequiredDeposit({
        status: 'confirmed',
        payment_status: 'pending',
        deposit_waived: false,
        party_size: 16,
        committed_party_size: 16,
        paypal_deposit_capture_id: null,
      }),
    ).toBe(true)
  })

  it('does not block when a required deposit is waived or already captured', () => {
    expect(
      hasUnpaidRequiredDeposit({
        status: 'pending_payment',
        payment_status: 'pending',
        deposit_waived: true,
        party_size: 16,
        committed_party_size: 16,
        paypal_deposit_capture_id: null,
      }),
    ).toBe(false)

    expect(
      hasUnpaidRequiredDeposit({
        status: 'confirmed',
        payment_status: 'pending',
        deposit_waived: false,
        party_size: 16,
        committed_party_size: 16,
        paypal_deposit_capture_id: 'PAYPAL-CAPTURE-1',
      }),
    ).toBe(false)
  })

  describe('a deposit recorded on the booking (review of 12 December 2026)', () => {
    const base = {
      status: 'pending_payment',
      payment_status: 'pending',
      deposit_waived: false,
      party_size: 4,
      committed_party_size: 4,
      paypal_deposit_capture_id: null,
      booking_type: 'regular',
    }

    it('blocks seating a small party whose own deposit is owed, which the size rule alone missed', () => {
      // A seasonal period can set a per-head deposit at any size; the booking row carries the figure.
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: 100 })).toBe(true)
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: '100.00' })).toBe(true)
    })

    it('still lets a small party with no deposit on record be seated', () => {
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: null })).toBe(false)
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: 0 })).toBe(false)
      expect(hasUnpaidRequiredDeposit(base)).toBe(false)
    })

    it('does not block when the recorded deposit is waived or paid', () => {
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: 100, deposit_waived: true })).toBe(false)
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: 100, payment_status: 'completed' })).toBe(false)
      expect(hasUnpaidRequiredDeposit({ ...base, deposit_amount: 100, paypal_deposit_capture_id: 'CAP-1' })).toBe(false)
    })

    it('leaves a confirmed booking taken without a deposit alone, whatever its size', () => {
      expect(
        hasUnpaidRequiredDeposit({ ...base, status: 'confirmed', payment_status: null, party_size: 10, committed_party_size: 10 }),
      ).toBe(false)
    })

    it('still holds a Christmas party of 6 to the Christmas deposit', () => {
      expect(
        hasUnpaidRequiredDeposit({ ...base, party_size: 6, committed_party_size: 6, booking_type: 'christmas' }),
      ).toBe(true)
    })
  })
})
