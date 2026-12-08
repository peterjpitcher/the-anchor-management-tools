// How the voucher history reads a redeem or undo that came from the till (A14). The till's
// transaction reference is `till:<order number>:<order id>`; AMS treats it as text, and the history
// shows "Till order <number>" for any reference that starts `till:`.

import { formatCurrency } from '@/lib/format'
import type { VoucherEvent } from '@/types/vouchers'

const TILL_REF = /^till:([^:\s]+):/

/** "Till order 123" for a till reference, or null for any other reference. */
export function tillOrderLabel(transactionRef: string | null | undefined): string | null {
  if (!transactionRef) return null
  const match = TILL_REF.exec(transactionRef)
  return match ? `Till order ${match[1]}` : null
}

/** The amount, in pounds, an edited event's before or after says the voucher took off, or null. */
function redeemedValueOf(side: unknown): string | null {
  if (!side || typeof side !== 'object') return null
  const pence = (side as Record<string, unknown>).redeemed_value_pence
  return typeof pence === 'number' ? formatCurrency(pence / 100) : null
}

/** True for the till telling the management app a voucher now takes off a different amount. */
function isTillWorthChange(event: Pick<VoucherEvent, 'action' | 'detail'>): boolean {
  const detail = event.detail
  return event.action === 'edited' && !!detail && typeof detail === 'object' && detail.channel === 'till'
}

/**
 * The heading of a history entry: the till's change of the discount given reads as that, not as
 * an edit of the hand-out details (Peter, 8 December 2026). Null means use the action's own label.
 */
export function tillEventLabel(event: Pick<VoucherEvent, 'action' | 'detail'>): string | null {
  return isTillWorthChange(event) ? 'Discount changed by the till' : null
}

/** A short note under a history entry that came from the till, or null. */
export function tillEventNote(event: Pick<VoucherEvent, 'action' | 'detail'>): string | null {
  const detail = event.detail
  if (!detail || typeof detail !== 'object') return null
  const ref = typeof detail.transaction_ref === 'string' ? detail.transaction_ref : null
  const order = tillOrderLabel(ref)
  if (event.action === 'undo_redeem' && detail.channel === 'till') {
    return order ? `Put back by the till (${order})` : 'Put back by the till'
  }
  if (isTillWorthChange(event)) {
    const before = redeemedValueOf(detail.before)
    const after = redeemedValueOf(detail.after)
    const change = after ? (before ? `${before} to ${after}` : `now ${after}`) : null
    if (change && order) return `${change} (${order})`
    return change ?? order
  }
  if (event.action === 'redeemed' || event.action === 'override_redeemed') return order
  return null
}
