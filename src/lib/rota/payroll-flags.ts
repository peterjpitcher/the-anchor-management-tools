export const PAYROLL_COULDNT_WORK_FLAG = 'couldnt_work';

export function parsePayrollFlags(flags: string): string[] {
  return flags
    .split(',')
    .map(flag => flag.trim())
    .filter(Boolean);
}

export function isCouldntWorkPayrollFlag(flag: string): boolean {
  const normalized = flag.trim().toLowerCase();
  return normalized === PAYROLL_COULDNT_WORK_FLAG || normalized === 'sick' || normalized === "couldn't work";
}

/** Clocked time outside the rota (or an unpaid break) that was not paid. */
export const PAYROLL_OUTSIDE_ROTA_FLAG = 'outside_rota';
/** A clock-in nobody has checked yet. Payroll cannot be approved while one remains. */
export const PAYROLL_NOT_CHECKED_FLAG = 'not_checked';
/** Still clocked in: no clock-out yet. Payroll cannot be approved while one remains. */
export const PAYROLL_OPEN_FLAG = 'still_clocked_in';
/** A rota shift that has passed with no clock-in. Needs a note, times, or deleting. */
export const PAYROLL_NO_CLOCK_IN_FLAG = 'no_clock_in';

const FLAG_LABELS: Record<string, string> = {
  [PAYROLL_OUTSIDE_ROTA_FLAG]: 'Time outside rota not paid',
  [PAYROLL_NOT_CHECKED_FLAG]: 'Not checked',
  [PAYROLL_OPEN_FLAG]: 'Still clocked in',
  [PAYROLL_NO_CLOCK_IN_FLAG]: 'No clock-in',
};

export function payrollFlagLabel(flag: string): string {
  if (isCouldntWorkPayrollFlag(flag)) return "Couldn't Work";
  return FLAG_LABELS[flag.trim()] ?? flag;
}

export function formatPayrollFlags(flags: string): string {
  return parsePayrollFlags(flags).map(payrollFlagLabel).join(', ');
}

export function hasCouldntWorkPayrollFlag(flags: string): boolean {
  return parsePayrollFlags(flags).some(isCouldntWorkPayrollFlag);
}
