import { HOLIDAY_PAY_PERCENTAGE } from './constants';

/** Monthly pay, holiday pay included, above which the manager is alerted to cut next month's hours. */
export const EARNINGS_ALERT_THRESHOLD = 833;

/**
 * Who earned over the alert threshold this month. Staff are paid 12.07% rolled-up holiday pay on
 * every hour (worker agreement), so what they actually receive is basic pay plus that: the
 * alert compares the total with holiday pay, and reports it. It used to compare basic pay only,
 * so someone on £760 basic (£852 paid) was never flagged.
 */
export function earningsOverThreshold(
  employees: ReadonlyArray<{ name: string; totalPay: number | null }>,
  threshold: number = EARNINGS_ALERT_THRESHOLD,
): Array<{ name: string; totalPay: number }> {
  return employees
    .map(e => ({ name: e.name, totalPay: Math.round((e.totalPay ?? 0) * (1 + HOLIDAY_PAY_PERCENTAGE) * 100) / 100 }))
    .filter(e => e.totalPay > threshold);
}
