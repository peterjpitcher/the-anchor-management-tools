/**
 * The messages the till (OJ-EPOS) asks this app to send when something is wrong and nobody is
 * looking: POST /api/till/alerts.
 *
 * Everything about the message is decided here, not by the caller. The till sends one check key
 * from a fixed list, one state, and fixed fields (minutes, a trading date, when it raised the
 * fault). No free text crosses, so nothing the till sends is copied into a message except the
 * numbers and the date. Owners are roles, never named people. Dates are YYYY-MM-DD.
 */

export const TILL_ALERT_CHECKS = [
  'relay_silent',
  'cashup_waiting',
  'cashup_refused',
  'sync_staff',
  'sync_tables',
  'sync_trading_days',
  'voucher_undo_waiting',
  'report_email_failed',
  'online_refund_needed',
  'day_not_closed',
  'online_capture_stuck',
] as const

export type TillAlertCheck = (typeof TILL_ALERT_CHECKS)[number]

export const TILL_ALERT_STATES = ['raised', 'cleared'] as const

export type TillAlertState = (typeof TILL_ALERT_STATES)[number]

/** The API key scope the endpoint asks for. Held by name: the '*' wildcard does not open it. */
export const TILL_ALERT_SCOPE = 'write:till_alerts'

/** One message per check and state in this window. */
export const TILL_ALERT_WINDOW_MINUTES = 10

/** Texts in any 24 hours, across every till check. Over it the email still goes. */
export const TILL_ALERT_SMS_DAILY_CAP = 10

/** The checks that are also texted, in both states. The rest are email only. */
export const TEXTED_CHECKS: readonly TillAlertCheck[] = ['relay_silent', 'cashup_refused']

export const TILL_ALERT_TEMPLATE_KEY = 'till_alert'

/** The checks that are about one trading date. For the others the date must be null. */
export const DATED_CHECKS: readonly TillAlertCheck[] = [
  'cashup_waiting',
  'cashup_refused',
  'day_not_closed',
]

export function isTextedCheck(check: TillAlertCheck): boolean {
  return TEXTED_CHECKS.includes(check)
}

export function isDatedCheck(check: TillAlertCheck): boolean {
  return DATED_CHECKS.includes(check)
}

const OWNER_DUTY = 'Owner: duty manager.'
const OWNER_TILL = 'Owner: whoever looks after the till.'
const FIRST_SYNC = 'First: open Sync status on the till back office.'

type Wording = { raised: string; cleared: string }

// {m} is the minutes and {d} the trading date. Plain GSM-7 characters only.
// The relay_silent raised text is a little shorter than the contract table's first draft: that
// wording ran to 168 characters before any number went in, so it could never be one text.
const WORDING: Record<TillAlertCheck, Wording> = {
  relay_silent: {
    raised: `Till alert: the print box has been silent for {m} minutes while the pub is open. ${OWNER_DUTY} First: check its lights and power by the bar printer.`,
    cleared: 'Till alert cleared: the print box is back after {m} minutes.',
  },
  cashup_refused: {
    raised: `Till alert: the management app refused the cash-up for {d}. ${OWNER_DUTY} First: open End of day on the till and read the reason.`,
    cleared: 'Till alert cleared: the cash-up for {d} is no longer refused.',
  },
  cashup_waiting: {
    raised: `Till alert: the cash-up for {d} has waited {m} minutes to reach the management app. ${OWNER_DUTY} ${FIRST_SYNC}`,
    cleared: 'Till alert cleared: the cash-up for {d} has been sent.',
  },
  sync_staff: {
    raised: `Till alert: the till has not refreshed its staff list for {m} minutes. ${OWNER_TILL} ${FIRST_SYNC}`,
    cleared: 'Till alert cleared: the staff list is refreshing again.',
  },
  sync_tables: {
    raised: `Till alert: the till has not refreshed its tables for {m} minutes. ${OWNER_TILL} ${FIRST_SYNC}`,
    cleared: 'Till alert cleared: the tables are refreshing again.',
  },
  sync_trading_days: {
    raised: `Till alert: the till has not refreshed opening hours and targets for {m} minutes. ${OWNER_TILL} ${FIRST_SYNC}`,
    cleared: 'Till alert cleared: opening hours and targets are refreshing again.',
  },
  // Raised by the till when a voucher undo has not reached this app for 10 minutes (A14). Email only.
  voucher_undo_waiting: {
    raised: `Till alert: a voucher taken off a till bill has not been put back in the management app. ${OWNER_DUTY} First: open Sync status on the till back office. If it is still waiting, undo the voucher in the management app by hand.`,
    cleared: "Till alert cleared: the till's voucher undos have reached the management app.",
  },
  // Raised by the till when a cash-up or weekly sales email could not be sent (A15). Email only.
  report_email_failed: {
    raised: `Till alert: a till report email could not be sent. ${OWNER_DUTY} First: open the till's Sync status page and press Retry, or check the management app's email log.`,
    cleared: 'Till alert cleared: till report emails are sending again.',
  },
  // Raised by the till when a phone payment taken through till bill payments could not go on the bill
  // and the till is refunding it (L24). Email only.
  online_refund_needed: {
    raised: `Till alert: a phone payment was taken but could not go on the bill and is being refunded. ${OWNER_DUTY} First: check the till.`,
    cleared: 'Till alert cleared: the phone payment refunds have gone back to the customers.',
  },
  // Raised by the till when a trading day has not been cashed up. Email only.
  day_not_closed: {
    raised: `Till alert: the till day for {d} has not been cashed up. ${OWNER_DUTY} First: open Cashing up on the till.`,
    cleared: 'Till alert cleared: the day has been cashed up.',
  },
  // Raised by the till when a phone payment is still not captured after 15 minutes, which stops the
  // day being cashed up. Email only.
  online_capture_stuck: {
    raised: `Till alert: a phone payment has not gone through after 15 minutes, so the day cannot be cashed up. ${OWNER_DUTY} First: open the bill on the till.`,
    cleared: 'Till alert cleared: the stuck phone payment has been settled.',
  },
}

/** The fixed sentence for a check and state, with the minutes and date filled in. */
export function buildTillAlertText(
  check: TillAlertCheck,
  state: TillAlertState,
  minutes: number,
  date: string | null
): string {
  return WORDING[check][state]
    .replaceAll('{m}', String(Math.max(0, Math.trunc(minutes))))
    .replaceAll('{d}', date ?? '')
}

/** The bracketed tag that starts the email subject. Never the default (PAYPAL ACTION NEEDED). */
export function tillAlertSubjectTag(state: TillAlertState): string {
  return state === 'raised' ? 'TILL ALERT' : 'TILL ALERT CLEARED'
}

/**
 * The ten minute slot a moment falls in, for a check and state. Passed to the SMS idempotency
 * guard as the dedupe stage, so two server instances that both let a request through still send
 * one text for a check and state in a slot.
 */
export function tillAlertSlot(
  check: TillAlertCheck,
  state: TillAlertState,
  nowMs: number = Date.now()
): string {
  const slot = Math.floor(nowMs / (TILL_ALERT_WINDOW_MINUTES * 60 * 1000))
  return `${check}:${state}:${slot}`
}
