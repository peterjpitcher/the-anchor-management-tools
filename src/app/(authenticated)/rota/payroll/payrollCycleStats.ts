// src/app/(authenticated)/rota/payroll/payrollCycleStats.ts

import type { PayrollRow } from '@/lib/rota/excel-export';
import { HOLIDAY_PAY_PERCENTAGE } from '@/lib/rota/constants';

/**
 * Rolled-up holiday pay (12.07%) on a basic pay figure. Staff are paid it on every hour
 * (see the worker agreement), so every pay total on the payroll screen shows it, so it is
 * never forgotten when budgeting. The accountant's export keeps basic pay only.
 */
export function holidayPayOn(basicPay: number): number {
  return Math.round(basicPay * HOLIDAY_PAY_PERCENTAGE * 100) / 100;
}

export interface CycleStats {
  plannedToDate: number;
  actualToDate: number;
  earnedToDate: number;
  /** Holiday pay on earnedToDate. */
  holidayPayToDate: number;
  /** earnedToDate plus holiday pay: what the period has cost so far. */
  totalCostToDate: number;
  totalPlannedFullCycle: number;
  hasCutoffRows: boolean;
}

export interface EmployeeCard {
  employeeId: string;
  employeeName: string;
  department: string;
  plannedHours: number;    // full cycle
  actualHours: number;     // full cycle
  hourlyRate: number | null;
  /** Every base rate paid this period, lowest first. More than one shows as "Varies". */
  hourlyRates: number[];
  totalPay: number; // full cycle
  earnedToDate: number;    // cutoff rows only
  holidayPayToDate: number; // holiday pay on earnedToDate
  totalCostToDate: number;  // earnedToDate + holidayPayToDate
}

/**
 * Computes aggregate planned/actual/earned stats scoped to rows where date < today.
 * Pass `today` as an argument (ISO date string) so the function is pure and testable.
 */
export function computeCycleStats(rows: PayrollRow[], today: string): CycleStats {
  const cutoff = rows.filter(r => r.date < today);
  const earnedToDate = Math.round(cutoff.reduce((s, r) => s + (r.totalPay ?? 0), 0) * 100) / 100;
  const holidayPayToDate = holidayPayOn(earnedToDate);
  return {
    plannedToDate: cutoff.reduce((s, r) => s + (r.plannedHours ?? 0), 0),
    actualToDate: cutoff.reduce((s, r) => s + (r.actualHours ?? 0), 0),
    earnedToDate,
    holidayPayToDate,
    totalCostToDate: Math.round((earnedToDate + holidayPayToDate) * 100) / 100,
    totalPlannedFullCycle: rows.reduce((s, r) => s + (r.plannedHours ?? 0), 0),
    hasCutoffRows: cutoff.length > 0,
  };
}

/**
 * Groups rows by employeeId and computes per-employee full-cycle totals
 * plus earned-to-date (cutoff rows only).
 * Returns cards sorted alphabetically by employeeName.
 * Note: employeeName and department are taken from the first row per employee;
 * callers should ensure consistent data per employeeId.
 */
export function computeEmployeeCards(rows: PayrollRow[], today: string): EmployeeCard[] {
  const map = new Map<string, EmployeeCard>();

  for (const row of rows) {
    if (!map.has(row.employeeId)) {
      map.set(row.employeeId, {
        employeeId: row.employeeId,
        employeeName: row.employeeName,
        department: row.department,
        plannedHours: 0,
        actualHours: 0,
        hourlyRate: row.hourlyRate,
        hourlyRates: [],
        totalPay: 0,
        earnedToDate: 0,
        holidayPayToDate: 0,
        totalCostToDate: 0,
      });
    }
    const card = map.get(row.employeeId)!;
    if (card.hourlyRate == null) card.hourlyRate = row.hourlyRate;
    if (row.hourlyRate != null && !card.hourlyRates.includes(row.hourlyRate)) card.hourlyRates.push(row.hourlyRate);
    card.plannedHours += row.plannedHours ?? 0;
    card.actualHours += row.actualHours ?? 0;
    card.totalPay = card.totalPay + (row.totalPay ?? 0);
    if (row.date < today) {
      card.earnedToDate += row.totalPay ?? 0;
    }
  }

  for (const card of map.values()) {
    card.earnedToDate = Math.round(card.earnedToDate * 100) / 100;
    card.holidayPayToDate = holidayPayOn(card.earnedToDate);
    card.totalCostToDate = Math.round((card.earnedToDate + card.holidayPayToDate) * 100) / 100;
    card.hourlyRates.sort((a, b) => a - b);
  }

  return [...map.values()].sort((a, b) =>
    a.employeeName.localeCompare(b.employeeName)
  );
}
