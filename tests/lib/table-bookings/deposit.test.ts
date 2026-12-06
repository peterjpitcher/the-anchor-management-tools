import { describe, it, expect } from 'vitest';
import {
  requiresDeposit,
  computeDepositAmount,
  getCanonicalDeposit,
} from '../../../src/lib/table-bookings/deposit';

describe('requiresDeposit', () => {
  it('returns false for parties under 7', () => {
    expect(requiresDeposit(1)).toBe(false);
    expect(requiresDeposit(4)).toBe(false);
    // Six is the party immediately below the threshold, pinned so an off-by-one shows.
    expect(requiresDeposit(6)).toBe(false);
  });

  it('returns true for parties of 7 or more', () => {
    expect(requiresDeposit(7)).toBe(true);
    // Seven to fourteen owed nothing between 2026-08-09 and 2026-12-06 and now do. This is the
    // band the change was made for, so it is asserted explicitly rather than left implied.
    expect(requiresDeposit(8)).toBe(true);
    expect(requiresDeposit(10)).toBe(true);
    expect(requiresDeposit(14)).toBe(true);
    expect(requiresDeposit(15)).toBe(true);
    expect(requiresDeposit(20)).toBe(true);
  });

  it('returns false when deposit is waived even for 7+', () => {
    expect(requiresDeposit(7, { depositWaived: true })).toBe(false);
    expect(requiresDeposit(50, { depositWaived: true })).toBe(false);
  });
});

describe('computeDepositAmount', () => {
  it('returns 0 below threshold', () => {
    expect(computeDepositAmount(1)).toBe(0);
    expect(computeDepositAmount(6)).toBe(0);
  });

  it('returns party_size * 10 at and above threshold', () => {
    expect(computeDepositAmount(7)).toBe(70);
    expect(computeDepositAmount(14)).toBe(140);
    expect(computeDepositAmount(15)).toBe(150);
    expect(computeDepositAmount(20)).toBe(200);
  });
});

describe('getCanonicalDeposit', () => {
  const baseBooking = {
    party_size: 12,
    deposit_amount: 120,
    deposit_amount_locked: null,
    status: 'confirmed',
    payment_status: null,
    deposit_waived: false,
  };

  it('locked amount always wins, even if other fields disagree', () => {
    const b = { ...baseBooking, deposit_amount_locked: 100, deposit_amount: 999, party_size: 12 };
    expect(getCanonicalDeposit(b)).toBe(100);
  });

  it('uses stored deposit_amount when booking is in payment-required state', () => {
    const b = { ...baseBooking, deposit_amount_locked: null, deposit_amount: 110, status: 'pending_payment', payment_status: 'pending' };
    expect(getCanonicalDeposit(b)).toBe(110);
  });

  it('falls back to fresh compute when no locked or stored amount and no payment-required state', () => {
    const b = { ...baseBooking, deposit_amount_locked: null, deposit_amount: null, status: 'confirmed', payment_status: null, party_size: 16 };
    expect(getCanonicalDeposit(b)).toBe(160);
  });

  it('returns 0 fresh-compute when party size is below threshold and nothing is stored', () => {
    const b = { ...baseBooking, deposit_amount_locked: null, deposit_amount: null, status: 'confirmed', payment_status: null, party_size: 4 };
    expect(getCanonicalDeposit(b)).toBe(0);
  });

  it('respects deposit_waived flag and returns 0', () => {
    const b = { ...baseBooking, deposit_amount_locked: null, deposit_amount: null, status: 'confirmed', payment_status: null, party_size: 50, deposit_waived: true };
    expect(getCanonicalDeposit(b)).toBe(0);
  });

  it('charges a Christmas booking of 6 a fresh deposit of 60', () => {
    const b = {
      ...baseBooking,
      deposit_amount_locked: null,
      deposit_amount: null,
      status: 'confirmed',
      payment_status: null,
      party_size: 6,
      booking_type: 'christmas',
    };
    expect(getCanonicalDeposit(b)).toBe(60);
  });

  it('returns 0 for a waived Christmas booking of 6', () => {
    const b = {
      ...baseBooking,
      deposit_amount_locked: null,
      deposit_amount: null,
      status: 'confirmed',
      payment_status: null,
      party_size: 6,
      booking_type: 'christmas',
      deposit_waived: true,
    };
    expect(getCanonicalDeposit(b)).toBe(0);
  });

  it('leaves a regular booking of 6 at 0 when booking_type is not christmas', () => {
    const b = {
      ...baseBooking,
      deposit_amount_locked: null,
      deposit_amount: null,
      status: 'confirmed',
      payment_status: null,
      party_size: 6,
      booking_type: 'regular',
    };
    expect(getCanonicalDeposit(b)).toBe(0);
  });
});

// Christmas bookings always take a 10 pounds per person deposit, at any party
// size. Regular bookings keep the 7+ threshold. A manager waiver still wins.
describe('Christmas deposits', () => {
  it('requires a deposit for a Christmas booking of 6', () => {
    expect(requiresDeposit(6, { isChristmas: true })).toBe(true);
    expect(computeDepositAmount(6, { isChristmas: true })).toBe(60);
  });

  it('requires no deposit for a Christmas booking of 6 when waived', () => {
    expect(requiresDeposit(6, { isChristmas: true, depositWaived: true })).toBe(false);
    expect(computeDepositAmount(6, { isChristmas: true, depositWaived: true })).toBe(0);
  });

  it('still requires no deposit for a normal booking of 6', () => {
    expect(requiresDeposit(6)).toBe(false);
    expect(computeDepositAmount(6)).toBe(0);
    expect(requiresDeposit(6, { isChristmas: false })).toBe(false);
    expect(computeDepositAmount(6, { isChristmas: false })).toBe(0);
  });

  it('still requires 70 pounds for a normal booking of 7', () => {
    expect(requiresDeposit(7)).toBe(true);
    expect(computeDepositAmount(7)).toBe(70);
  });

  it('a Christmas booking of 4 pays, where an ordinary booking of 4 does not', () => {
    // The two rules differ below the group threshold: Christmas is owed at any party size.
    expect(requiresDeposit(4, { isChristmas: true })).toBe(true);
    expect(computeDepositAmount(4, { isChristmas: true })).toBe(40);
    expect(requiresDeposit(4)).toBe(false);
    expect(computeDepositAmount(4)).toBe(0);
  });

  it('charges 10 pounds per person for a larger Christmas booking', () => {
    expect(computeDepositAmount(20, { isChristmas: true })).toBe(200);
  });
});

// Owner requirement, 26 November 2026: a Christmas booking can seat more people than are having
// Christmas dinner. The Christmas deposit is per diner; the group rule stays on the seats, from
// 7 seats since 6 December 2026, and the larger of the two is owed, never both.
describe('Christmas bookings with more seats than Christmas dinners', () => {
  it('charges 6 seats with 4 Christmas dinners GBP 40, never GBP 60', () => {
    // Below the group threshold only the diners are charged.
    expect(computeDepositAmount(6, { isChristmas: true, christmasDiners: 4 })).toBe(40);
  });

  it('charges 12 seats with 9 Christmas dinners GBP 120: the group rule on the seats is larger', () => {
    // This was GBP 90 while the group rule started at 15. From 7 seats the group rule asks for
    // GBP 120, which beats the GBP 90 on the diners. One or the other, never GBP 210.
    expect(computeDepositAmount(12, { isChristmas: true, christmasDiners: 9 })).toBe(120);
  });

  it('lets the group rule on the seats win when it asks for more', () => {
    expect(computeDepositAmount(20, { isChristmas: true, christmasDiners: 9 })).toBe(200);
    expect(computeDepositAmount(16, { isChristmas: true, christmasDiners: 15 })).toBe(160);
  });

  it('treats a diner count equal to the seats, or none, as every seat', () => {
    expect(computeDepositAmount(12, { isChristmas: true, christmasDiners: 12 })).toBe(120);
    expect(computeDepositAmount(12, { isChristmas: true, christmasDiners: null })).toBe(120);
  });

  it('ignores the diner count on a booking that is not Christmas, and honours a waiver', () => {
    // An ordinary booking of 12 owes the group deposit on every seat, GBP 120, never GBP 90.
    expect(computeDepositAmount(12, { christmasDiners: 9 })).toBe(120);
    expect(computeDepositAmount(6, { christmasDiners: 4 })).toBe(0);
    expect(computeDepositAmount(12, { isChristmas: true, christmasDiners: 9, depositWaived: true })).toBe(0);
  });

  it('works the canonical deposit out on the diners when nothing is stored', () => {
    expect(
      getCanonicalDeposit({
        party_size: 6,
        booking_type: 'christmas',
        christmas_diner_count: 4,
        deposit_amount: null,
        deposit_amount_locked: null,
        deposit_waived: false,
        status: 'confirmed',
        payment_status: null,
      }),
    ).toBe(40);
  });

  it('works the canonical deposit out on the seats when the group rule asks for more', () => {
    expect(
      getCanonicalDeposit({
        party_size: 12,
        booking_type: 'christmas',
        christmas_diner_count: 9,
        deposit_amount: null,
        deposit_amount_locked: null,
        deposit_waived: false,
        status: 'confirmed',
        payment_status: null,
      }),
    ).toBe(120);
  });

  // A booking taken before the threshold moved keeps what it was asked for (owner decision,
  // 6 December 2026): the stored figure wins over a fresh GBP 120.
  it('keeps the stored GBP 90 while the deposit is owed', () => {
    expect(
      getCanonicalDeposit({
        party_size: 12,
        booking_type: 'christmas',
        christmas_diner_count: 9,
        deposit_amount: 90,
        deposit_amount_locked: null,
        deposit_waived: false,
        status: 'confirmed',
        payment_status: 'pending',
      }),
    ).toBe(90);
  });
});

describe('depositPerPersonForBooking on a mixed Christmas table', () => {
  it('divides by the diners, never the seats, when no rate was recorded', async () => {
    const { depositPerPersonForBooking } = await import('../../../src/lib/table-bookings/deposit-terms');
    expect(depositPerPersonForBooking({ christmas_diner_count: 9 }, 90, 12)).toBe(10);
    expect(depositPerPersonForBooking({ deposit_rate: 10, christmas_diner_count: 9 }, 90, 12)).toBe(10);
  });
});
