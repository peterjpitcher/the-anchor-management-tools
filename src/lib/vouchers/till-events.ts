// How the voucher history reads a redeem or undo that came from the till (A14). The till's
// transaction reference is `till:<order number>:<order id>`; AMS treats it as text, and the history
// shows "Till order <number>" for any reference that starts `till:`.

import type { VoucherEvent } from '@/types/vouchers'

const TILL_REF = /^till:([^:\s]+):/

/** "Till order 123" for a till reference, or null for any other reference. */
export function tillOrderLabel(transactionRef: string | null | undefined): string | null {
  if (!transactionRef) return null
  const match = TILL_REF.exec(transactionRef)
  return match ? `Till order ${match[1]}` : null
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
  if (event.action === 'redeemed' || event.action === 'override_redeemed') return order
  return null
}
