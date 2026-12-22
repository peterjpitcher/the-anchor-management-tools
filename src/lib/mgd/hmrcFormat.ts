/**
 * Machine Games Duty rate this venue pays. Every machine here is charged at the standard rate;
 * the database works out each collection's duty at the same rate (`mgd_collections.mgd_amount`).
 */
export const MGD_STANDARD_RATE = 0.2

export type MgdHmrcReturnSummary = {
  total_net_take: number | null | undefined
  /** The sum of the per-collection duty. Not used for the boxes: see buildMgdHmrcLines. */
  total_mgd?: number | null | undefined
  /** Dutiable machines available for play at the end of the period (Box 1). */
  machine_count?: number | null
}

export type MgdHmrcLine = {
  box: number
  label: string
  value: string
}

/** Coerce to a finite number, defaulting to 0. */
function toAmount(value: number | null | undefined): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** Format a GBP amount to the exact penny — never rounded to whole pounds. */
function fmtMoney(value: number): string {
  return `£${toAmount(value).toFixed(2)}`
}

/**
 * The duty due on a period's net takings at the standard rate, to the penny.
 *
 * Worked out from the period total, as HMRC does, not by adding up each collection's duty: each
 * collection is rounded to the penny on its own, so their sum can be a few pence away from 20% of
 * the total. Integer pence avoid float drift (20% of n pence is n / 5 pence).
 */
export function mgdDutyForNetTake(netTake: number | null | undefined): number {
  const pence = Math.round(toAmount(netTake) * 100)
  return Math.round(pence / 5) / 100
}

export function buildMgdHmrcLines(returnSummary: MgdHmrcReturnSummary): MgdHmrcLine[] {
  const netTake = toAmount(returnSummary.total_net_take)
  const machineCount = Math.max(0, Math.round(toAmount(returnSummary.machine_count)))
  const duty = mgdDutyForNetTake(netTake)

  return [
    { box: 1, label: 'Number of machines available for play at the end of the period', value: String(machineCount) },
    { box: 2, label: 'Total net takings liable to higher rate of duty', value: fmtMoney(0) },
    { box: 3, label: 'MGD due at higher rate', value: fmtMoney(0) },
    { box: 4, label: 'Total net takings liable to standard rate of duty', value: fmtMoney(netTake) },
    { box: 5, label: 'MGD due at standard rate', value: fmtMoney(duty) },
    { box: 6, label: 'Total net takings liable to lower rate of duty', value: fmtMoney(0) },
    { box: 7, label: 'MGD due at lower rate', value: fmtMoney(0) },
    { box: 8, label: 'Duty payable before any adjustments', value: fmtMoney(duty) },
    { box: 9, label: 'Under declared duty from previous MGD periods', value: fmtMoney(0) },
    { box: 10, label: 'Amount of duty brought forward', value: fmtMoney(0) },
    { box: 11, label: 'Negative amount of duty to carry forward to next return', value: fmtMoney(0) },
    { box: 12, label: 'Net duty payable on this return', value: fmtMoney(duty) },
  ]
}
