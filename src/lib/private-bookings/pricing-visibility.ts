/**
 * Private hire money is shown only to staff with `private_bookings.view_pricing` (or `manage`).
 * Owner decision, 19 December 2026: staff without it must not see private hire prices or
 * payments. The dashboard and receipts already respected this; the bookings list and detail
 * page did not, so the figures went to the browser and onto the screen.
 *
 * The money is removed on the server, before anything reaches the page, so hiding a section in
 * the browser is a second guard and not the only one. Pure, with no server imports.
 */
import type { PrivateBookingItem, PrivateBookingWithDetails } from '@/types/private-bookings'
import { contractOutOfDate, type ContractTermsItem } from '@/lib/private-bookings/contract-terms'
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection'

/** True when this set of private_bookings actions may see prices and payments. */
export function canViewPrivateBookingPricing(actions: Iterable<string>): boolean {
  const set = actions instanceof Set ? actions : new Set(actions)
  return set.has('view_pricing') || set.has('manage')
}

/** Audit fields whose old and new values are amounts of money. */
const MONEY_AUDIT_FIELDS = new Set([
  'deposit_amount',
  'total_amount',
  'discount_amount',
  'discount_value',
  'refund_due_amount',
  'unit_price',
  'line_total',
  'amount',
  'bar_tab_limit',
  'bar_tab_prepaid_amount',
])

function stripItem(item: PrivateBookingItem): PrivateBookingItem {
  return {
    ...item,
    unit_price: 0,
    line_total: 0,
    discount_value: undefined,
    space: item.space
      ? { ...item.space, rate_per_hour: 0, setup_fee: 0 }
      : item.space,
    package: item.package ? { ...item.package, cost_per_head: 0 } : item.package,
    vendor: item.vendor ? { ...item.vendor, typical_rate: undefined, typical_rate_normalized: undefined } : item.vendor,
  }
}

/**
 * The booking with every price, total, deposit amount, payment and refund figure taken out, and
 * `pricing_hidden` set so the page knows to leave the money sections out. Amounts the type
 * requires become 0; the page must not show them (it checks `pricing_hidden`).
 */
export function stripPrivateBookingMoney<T extends Partial<PrivateBookingWithDetails>>(booking: T): T {
  // Whether the contract is out of date is read from the real prices, before they go: compared
  // with the stripped ones, every priced contract would look changed. Only where the items were
  // loaded (the booking page); without them the price cannot be worked out at all.
  const contractStale = booking.items
    ? contractOutOfDate(
        { ...booking, date_tbd: isBookingDateTbd(booking) },
        booking.items as unknown as ContractTermsItem[],
      )
    : undefined
  const stripped: T = {
    ...booking,
    pricing_hidden: true,
    ...(contractStale !== undefined ? { contract_stale: contractStale } : {}),
    // The snapshot of the contract's terms holds its total.
    contract_terms: booking.contract_terms === undefined ? undefined : null,
    deposit_amount: 0,
    total_amount: 0,
    discount_amount: undefined,
    refund_due_amount: null,
    bar_tab_limit: undefined,
    bar_tab_prepaid_amount: undefined,
    calculated_total: undefined,
    vat_amount: undefined,
    supplementary_charges_total: undefined,
    invoice_balance_total: undefined,
    invoice_credits_total: undefined,
    gross_total: undefined,
    total_balance_paid: undefined,
    balance_remaining: undefined,
    applied_deposit_amount: undefined,
    payments: booking.payments ? [] : booking.payments,
  }
  if (booking.items) {
    stripped.items = booking.items.map(stripItem)
  }
  if (booking.audit_trail) {
    stripped.audit_trail = booking.audit_trail.map((entry) =>
      entry.field_name && MONEY_AUDIT_FIELDS.has(entry.field_name)
        ? { ...entry, old_value: undefined, new_value: undefined }
        : entry,
    )
  }
  return stripped
}

/** Strip the money from each booking unless the user may see it. */
export function applyPrivateBookingPricingVisibility<T extends Partial<PrivateBookingWithDetails>>(
  bookings: T[],
  canViewPricing: boolean,
): T[] {
  return canViewPricing ? bookings : bookings.map(stripPrivateBookingMoney)
}

/** Price columns on the reference lists used to build a booking (rooms, catering, suppliers). */
const REFERENCE_PRICE_FIELDS = [
  'rate_per_hour',
  'setup_fee',
  'cost_per_head',
  'minimum_spend',
  'price',
  'price_per_person',
  'typical_rate',
  'typical_rate_normalized',
] as const

/**
 * A room, catering package or supplier row with its prices taken out, for staff without
 * view_pricing. Price fields present on the row become null; `pricing_hidden` is set.
 */
export function stripReferencePrices<T extends object>(row: T): T & { pricing_hidden: true } {
  const stripped: Record<string, unknown> = { ...row, pricing_hidden: true }
  for (const field of REFERENCE_PRICE_FIELDS) {
    if (field in stripped) stripped[field] = null
  }
  return stripped as T & { pricing_hidden: true }
}

/** Strip the prices from each reference row unless the user may see them. */
export function applyReferencePriceVisibility<T extends object>(rows: T[], canViewPricing: boolean): T[] {
  return canViewPricing ? rows : rows.map(stripReferencePrices)
}
