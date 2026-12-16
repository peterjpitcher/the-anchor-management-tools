// How vouchers are used (A19, Peter 15 December 2026: "we can measure how effective vouchers are being").
// Worked out from the voucher rows the overview already loads. Pure: the caller passes today's London date.

import { addMonthsToIsoDate, toLocalIsoDate } from '@/lib/dateUtils'
import type { VoucherStatus } from '@/types/vouchers'

/** The vouchers handed out in the last 12 months are counted, by the London date they were handed out. */
export const RESULTS_WINDOW_MONTHS = 12

export interface ResultsVoucherRow {
  status: VoucherStatus
  type_id: string
  issued_at: string | null
  expiry_date: string | null
  batch_id: string
}

export interface ResultsBatchInfo {
  slip: boolean
  digital: boolean
}

export type MadeHow = 'a4_card' | 'printed_slip' | 'emailed'

export interface ResultsCounts {
  handedOut: number
  used: number
  expired: number
  /** Cancelled plus replaced. */
  cancelled: number
  stillOut: number
  /** Used as a whole percentage of those no longer out (used / (used + expired)); null when none. */
  usedPercent: number | null
}

export interface ResultsRow extends ResultsCounts {
  key: string
  label: string
}

export interface VoucherResults {
  windowStartIso: string
  byType: ResultsRow[]
  byMethod: ResultsRow[]
  total: ResultsCounts
}

const MADE_HOW_NAMES: Record<MadeHow, string> = {
  a4_card: 'A4 card',
  printed_slip: 'Printed slip',
  emailed: 'Emailed',
}

const MADE_HOW_ORDER: MadeHow[] = ['a4_card', 'printed_slip', 'emailed']

function emptyCounts(): ResultsCounts {
  return { handedOut: 0, used: 0, expired: 0, cancelled: 0, stillOut: 0, usedPercent: null }
}

function finish(counts: ResultsCounts): ResultsCounts {
  const finished = counts.used + counts.expired
  return { ...counts, usedPercent: finished === 0 ? null : Math.round((counts.used / finished) * 100) }
}

/** The share as shown on screen: "n/a" when no voucher has finished yet. */
export function formatUsedShare(usedPercent: number | null): string {
  return usedPercent === null ? 'n/a' : `${usedPercent}%`
}

export function madeHowOf(batch: ResultsBatchInfo | undefined): MadeHow {
  if (batch?.digital) return 'emailed'
  if (batch?.slip) return 'printed_slip'
  return 'a4_card'
}

/**
 * Counts vouchers handed out (issued_at) in the last 12 months. An issued voucher past its use by date
 * counts as expired even before the nightly sweep marks it, as the voucher page does. Cancelled and
 * replaced both count under cancelled. Types with nothing handed out still get a row, so the table is complete.
 */
export function computeVoucherResults(
  vouchers: ResultsVoucherRow[],
  batches: ReadonlyMap<string, ResultsBatchInfo>,
  types: { id: string; displayTitle: string }[],
  todayIso: string
): VoucherResults {
  const windowStartIso = addMonthsToIsoDate(todayIso, -RESULTS_WINDOW_MONTHS)
  const byType = new Map<string, ResultsCounts>(types.map((type) => [type.id, emptyCounts()]))
  const byMethod = new Map<MadeHow, ResultsCounts>(MADE_HOW_ORDER.map((how) => [how, emptyCounts()]))
  const total = emptyCounts()

  for (const row of vouchers) {
    if (!row.issued_at) continue
    const handedOutOn = toLocalIsoDate(new Date(row.issued_at))
    if (handedOutOn < windowStartIso || handedOutOn > todayIso) continue

    const typeCounts = byType.get(row.type_id) ?? emptyCounts()
    byType.set(row.type_id, typeCounts)
    const methodCounts = byMethod.get(madeHowOf(batches.get(row.batch_id))) as ResultsCounts

    const pastDue = row.status === 'issued' && row.expiry_date !== null && row.expiry_date < todayIso
    for (const counts of [typeCounts, methodCounts, total]) {
      counts.handedOut += 1
      if (row.status === 'redeemed') counts.used += 1
      else if (row.status === 'expired' || pastDue) counts.expired += 1
      else if (row.status === 'cancelled' || row.status === 'replaced') counts.cancelled += 1
      else if (row.status === 'issued') counts.stillOut += 1
    }
  }

  const titles = new Map(types.map((type) => [type.id, type.displayTitle]))
  return {
    windowStartIso,
    byType: Array.from(byType.entries()).map(([id, counts]) => ({
      key: id,
      label: titles.get(id) ?? id,
      ...finish(counts),
    })),
    byMethod: MADE_HOW_ORDER.map((how) => ({
      key: how,
      label: MADE_HOW_NAMES[how],
      ...finish(byMethod.get(how) as ResultsCounts),
    })),
    total: finish(total),
  }
}
