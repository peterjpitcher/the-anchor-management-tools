// src/lib/cashing-up/format.ts
//
// The one set of money formatters for the cashing-up screens, so every card, table and message
// shows pounds the same way. The printed weekly sheet keeps its own (it leaves zero cells blank).

const POUNDS = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' })
const WHOLE_POUNDS = new Intl.NumberFormat('en-GB', {
  style: 'currency',
  currency: 'GBP',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
})
const AMOUNT = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** £1,234.50, and -£5.00 below zero. */
export function formatCashupMoney(amount: number): string {
  return POUNDS.format(amount)
}

/** £1,235: for chart axes and headline figures where pence are noise. */
export function formatCashupWholePounds(amount: number): string {
  return WHOLE_POUNDS.format(amount)
}

/** 1,234.50 with no symbol: for table cells beside a separate £ sign. */
export function formatCashupAmount(amount: number): string {
  return AMOUNT.format(amount)
}
