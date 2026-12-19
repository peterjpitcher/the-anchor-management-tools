/**
 * The rules for the employee details that both the staff forms and the new starter onboarding
 * form collect. They used to live in two places with two different shapes, so a record that one
 * path accepted (an NI number with spaces in it, say) was then refused by the other, and a
 * manager could not correct it. Both paths now normalise and check with these functions.
 *
 * Pure functions only: no Supabase, no Zod, safe to import from client components.
 */
import { getTodayIsoDate, isValidIsoDate } from '@/lib/dateUtils';

export const NI_NUMBER_PATTERN = /^[A-Z]{2}\d{6}[A-Z]$/;
export const SORT_CODE_PATTERN = /^\d{2}-\d{2}-\d{2}$/;
export const ACCOUNT_NUMBER_PATTERN = /^\d{8}$/;

/**
 * Longest values the free-text employee fields accept, shared by the staff forms
 * (src/services/employees.ts) and the new starter's own onboarding form, so one path never
 * accepts what the other refuses. Generous on purpose: they stop pasted essays, not real names.
 */
export const EMPLOYEE_TEXT_LIMITS = {
  name: 100,
  preferred_name: 60,
  job_title: 100,
  address: 500,
  post_code: 20,
  relationship: 60,
  bank_name: 100,
  payee_name: 120,
  branch_address: 500,
  uniform_preference: 200,
  health_text: 2000,
} as const;

export function tooLongMessage(label: string, limit: number): string {
  return `${label} must be ${limit} characters or fewer.`;
}

export const NI_NUMBER_MESSAGE = 'NI number must be in format: AA123456A';
export const SORT_CODE_MESSAGE = 'Sort code must be 6 digits';
export const ACCOUNT_NUMBER_MESSAGE = 'Account number must be exactly 8 digits';

/** "ab 12 34 56 c" becomes "AB123456C". */
export function normaliseNiNumber(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

/** "123456", "12 34 56" and "12-34-56" all become "12-34-56". Anything else is returned trimmed. */
export function normaliseSortCode(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length === 6
    ? `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`
    : value.trim();
}

/** "1234 5678" becomes "12345678". */
export function normaliseAccountNumber(value: string): string {
  return value.replace(/\s+/g, '');
}

/** Youngest and oldest ages we accept for a date of birth. Under 16 cannot be employed here. */
const MINIMUM_EMPLOYEE_AGE = 16;
const MAXIMUM_EMPLOYEE_AGE = 100;

/** Whole years between a date of birth and a date, both YYYY-MM-DD. */
export function ageOnDate(dateOfBirthIso: string, onIso: string): number {
  const [birthYear, birthMonth, birthDay] = dateOfBirthIso.split('-').map(Number);
  const [year, month, day] = onIso.split('-').map(Number);
  let age = year - birthYear;
  if (month < birthMonth || (month === birthMonth && day < birthDay)) age -= 1;
  return age;
}

/**
 * Checks a date of birth typed into a form. Returns a message to show, or null when it is fine.
 * `todayIso` defaults to today in London.
 */
export function dateOfBirthError(value: string | null | undefined, todayIso: string = getTodayIsoDate()): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return 'Date of birth is required';
  if (!isValidIsoDate(trimmed)) return 'Enter a real date of birth';
  if (trimmed >= todayIso) return 'Date of birth must be in the past';
  const age = ageOnDate(trimmed, todayIso);
  if (age < MINIMUM_EMPLOYEE_AGE) return `You must be at least ${MINIMUM_EMPLOYEE_AGE} to work here. Check the date of birth`;
  if (age > MAXIMUM_EMPLOYEE_AGE) return 'Check the date of birth: that would make you over 100';
  return null;
}

/** True when the person is under 18 on the given date (licensing and working time rules apply). */
export function isUnder18(dateOfBirthIso: string | null | undefined, onIso: string = getTodayIsoDate()): boolean {
  if (!dateOfBirthIso || !isValidIsoDate(dateOfBirthIso)) return false;
  return ageOnDate(dateOfBirthIso, onIso) < 18;
}

// ---------------------------------------------------------------------------
// Parent or guardian (workers under 18)
// ---------------------------------------------------------------------------

const GUARDIAN_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const GUARDIAN_NAME_MESSAGE = 'Enter the full name of a parent or guardian';
export const GUARDIAN_EMAIL_MESSAGE = 'Enter a valid email address for a parent or guardian';

/** Whether a parent or guardian email looks like an address. Blank is "not given", not valid. */
export function guardianEmailError(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed.length > 254 || !GUARDIAN_EMAIL_PATTERN.test(trimmed)) return GUARDIAN_EMAIL_MESSAGE;
  return null;
}

/** A guardian name that is a real full name: at least two characters, at most 120. */
export function guardianNameError(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  if (trimmed.length < 2 || trimmed.length > 120) return GUARDIAN_NAME_MESSAGE;
  return null;
}

/**
 * The parent or guardian fields a person under 18 on `onIso` must give. Nothing is required of
 * someone 18 or over (or with no usable date of birth: that has its own message).
 */
export function guardianFieldErrors(
  input: { date_of_birth?: string | null; guardian_name?: string | null; guardian_email?: string | null },
  onIso: string = getTodayIsoDate(),
): { guardian_name?: string; guardian_email?: string } {
  if (!isUnder18(input.date_of_birth, onIso)) return {};
  const errors: { guardian_name?: string; guardian_email?: string } = {};
  const name = guardianNameError(input.guardian_name);
  const email = guardianEmailError(input.guardian_email);
  if (name) errors.guardian_name = name;
  if (email) errors.guardian_email = email;
  return errors;
}
