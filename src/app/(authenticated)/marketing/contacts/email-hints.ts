// Address checks shared by the add and import dialogs. Kept apart from ImportModal so the add
// dialog does not pull in the CSV parser (papaparse) with them.

/**
 * Mirrors `FREEMAIL_LABELS` in `src/services/marketing-contacts.ts`. Duplicated because that
 * module pulls in the service-role client and must never reach the browser bundle. This copy
 * only powers a review hint, never a decision: a free-mail domain has no effect on whether a
 * contact can be emailed, so the two lists drifting apart is cosmetic rather than a bug.
 */
const FREEMAIL_LABELS = new Set([
  'gmail',
  'googlemail',
  'hotmail',
  'outlook',
  'live',
  'yahoo',
  'ymail',
  'icloud',
  'me',
  'aol',
  'btinternet',
  'sky',
  'talktalk',
  'virginmedia',
  'msn',
])

/** Deliberately loose, matching the service. A bounce is what really proves an address. */
export const EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

export function isFreemail(email: string): boolean {
  const domain = email.toLowerCase().split('@')[1]
  if (!domain) return false
  return FREEMAIL_LABELS.has(domain.split('.')[0] ?? '')
}
