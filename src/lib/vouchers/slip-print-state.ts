// The state of the latest "Print at the bar" request for a voucher (A19), worked out from the stored row.
// Pure: the caller passes `now`, so the wording is testable and never depends on the host clock.

import { formatDateTimeInLondon } from '@/lib/dateUtils'

export type PrintRequestStoredState = 'waiting' | 'taken' | 'printed' | 'not_printed'

/** A print request as stored (snake_case), reduced to what the state needs. */
export interface PrintRequestRow {
  id: string
  kind: 'first' | 'reprint'
  state: PrintRequestStoredState
  asked_at: string
  taken_at: string | null
  finished_at: string | null
  reason: string | null
}

export type VoucherPrintState =
  | { state: 'waiting'; askedAt: string }
  | { state: 'taken'; askedAt: string }
  | { state: 'printed'; at: string }
  | { state: 'not_printed'; reason: string; at: string | null }

/**
 * A request left alone this long is treated as over: the till is off, or took it and never answered.
 * The till's own take route gives up on a waiting request after 10 minutes, but only when the till
 * calls it, so a switched-off till would leave a row waiting for ever and block the button.
 */
export const PRINT_REQUEST_STALE_MS = 15 * 60 * 1000

export const NOT_COLLECTED_REASON = 'The till did not collect it in time'
export const NO_ANSWER_REASON = 'No answer from the till'

/** The state of one request at `now`. A waiting or taken request older than 15 minutes counts as not printed. */
export function derivePrintState(row: PrintRequestRow, now: Date): VoucherPrintState {
  if (row.state === 'printed') {
    return { state: 'printed', at: row.finished_at ?? row.asked_at }
  }
  if (row.state === 'not_printed') {
    return { state: 'not_printed', reason: row.reason?.trim() || 'The till could not print it', at: row.finished_at }
  }
  if (row.state === 'taken') {
    const since = Date.parse(row.taken_at ?? row.asked_at)
    if (Number.isNaN(since) || now.getTime() - since > PRINT_REQUEST_STALE_MS) {
      return { state: 'not_printed', reason: NO_ANSWER_REASON, at: null }
    }
    return { state: 'taken', askedAt: row.asked_at }
  }
  const asked = Date.parse(row.asked_at)
  if (Number.isNaN(asked) || now.getTime() - asked > PRINT_REQUEST_STALE_MS) {
    return { state: 'not_printed', reason: NOT_COLLECTED_REASON, at: null }
  }
  return { state: 'waiting', askedAt: row.asked_at }
}

/** True while the till may still print it, so a second request must wait. */
export function isPrintRequestActive(state: VoucherPrintState | null): boolean {
  return state !== null && (state.state === 'waiting' || state.state === 'taken')
}

/** The words beside the button, for example "Printed at 14:32 on 15 Dec 2026". */
export function describePrintState(state: VoucherPrintState | null): string | null {
  if (!state) return null
  switch (state.state) {
    case 'waiting':
      return 'Waiting for the till'
    case 'taken':
      return 'The till has it and is printing'
    case 'printed': {
      const time = formatDateTimeInLondon(state.at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      const date = formatDateTimeInLondon(state.at, { day: 'numeric', month: 'short', year: 'numeric' })
      return `Printed at ${time} on ${date}`
    }
    case 'not_printed':
      return state.reason === NO_ANSWER_REASON ? NO_ANSWER_REASON : `Not printed: ${state.reason}`
  }
}
