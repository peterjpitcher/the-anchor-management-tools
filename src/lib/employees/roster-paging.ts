/** The largest roster page a caller may ask for. */
export const MAX_EMPLOYEE_ROSTER_PAGE_SIZE = 100;

/** A roster page size: 50 when missing or not a positive number, never more than 100. */
export function clampEmployeeRosterPageSize(pageSize: unknown): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize < 1) return 50;
  return Math.min(Math.floor(pageSize), MAX_EMPLOYEE_ROSTER_PAGE_SIZE);
}
