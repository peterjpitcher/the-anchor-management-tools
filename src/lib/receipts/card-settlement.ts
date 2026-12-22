/**
 * Paying off the American Express card, seen from both statements.
 *
 * Amex spend is held line by line from the Amex statement. Paying the card off then shows twice
 * more: as a "PAYMENT RECEIVED" line on the Amex statement, and as a payment
 * out to American Express on the bank statement. Neither is income or spend in its own right, so
 * any total that adds both statements must leave both out, or the same spend is counted twice.
 *
 * The bank-side payment is recognised only when it names American Express and an Amex payment
 * line of exactly the same amount was received within a few days. A bank payment to Amex with no
 * matching Amex line (for example, before that Amex statement is imported) stays in: its spend
 * is then not held anywhere else, so counting it once is right.
 *
 * The SQL in the monthly insights functions applies the same test; keep the two in step.
 */

export type SettlementCandidate = {
  id: string
  source_type?: string | null
  transaction_date: string | null
  details: string | null
  amount_in: number | null
  amount_out: number | null
}

/** Days after the bank payment within which Amex records it as received. */
export const AMEX_PAYMENT_DAYS_AFTER = 10
/** Days before the bank payment, for a bank statement that dates the payment late. */
export const AMEX_PAYMENT_DAYS_BEFORE = 3

const BANK_AMEX_PAYEE = /AMERICAN\s*EXP|\bAMEX\b/i

/** An Amex statement line that is the card being paid off, as the Amex importer classifies it. */
export function isAmexSettlementLine(row: Pick<SettlementCandidate, 'source_type' | 'details'>): boolean {
  if (row.source_type !== 'amex') return false
  const upper = (row.details ?? '').trim().toUpperCase()
  // "CREDIT FOR ..." lines (e.g. CREDIT FOR INTEREST CHARGE) are refunds of a charge, not the card
  // being paid off, so they stay in and net against the charge they reverse.
  return upper.startsWith('PAYMENT RECEIVED')
}

/** A bank payment out whose description names American Express. Not enough on its own. */
export function looksLikeBankPaymentToAmex(row: Pick<SettlementCandidate, 'source_type' | 'details' | 'amount_out'>): boolean {
  if ((row.source_type ?? 'bank') !== 'bank') return false
  if (!(Number(row.amount_out ?? 0) > 0)) return false
  return BANK_AMEX_PAYEE.test(row.details ?? '')
}

function toPence(value: number | null | undefined): number {
  return Math.round(Number(value ?? 0) * 100)
}

function dayNumber(isoDate: string): number {
  return Math.floor(Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`) / 86_400_000)
}

/**
 * The ids of every row that is one side of paying off the Amex card: each Amex payment line, and
 * each bank payment to Amex that an Amex payment line of the same amount matches. Each Amex line
 * matches at most one bank payment.
 */
export function findCardSettlementIds(rows: readonly SettlementCandidate[]): Set<string> {
  const ids = new Set<string>()
  const amexPayments = new Map<number, Array<{ day: number; used: boolean }>>()

  for (const row of rows) {
    if (!isAmexSettlementLine(row)) continue
    ids.add(row.id)
    if (!row.transaction_date) continue
    const pence = toPence(row.amount_in)
    if (pence <= 0) continue
    const list = amexPayments.get(pence) ?? []
    list.push({ day: dayNumber(row.transaction_date), used: false })
    amexPayments.set(pence, list)
  }

  const bankPayments = rows
    .filter((row) => row.transaction_date && looksLikeBankPaymentToAmex(row))
    .sort((left, right) => String(left.transaction_date).localeCompare(String(right.transaction_date)))

  for (const row of bankPayments) {
    const candidates = amexPayments.get(toPence(row.amount_out))
    if (!candidates) continue
    const bankDay = dayNumber(row.transaction_date as string)
    const match = candidates
      .filter((candidate) => !candidate.used)
      .filter((candidate) => candidate.day >= bankDay - AMEX_PAYMENT_DAYS_BEFORE && candidate.day <= bankDay + AMEX_PAYMENT_DAYS_AFTER)
      .sort((left, right) => Math.abs(left.day - bankDay) - Math.abs(right.day - bankDay))[0]
    if (!match) continue
    match.used = true
    ids.add(row.id)
  }

  return ids
}
