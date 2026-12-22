/**
 * Small, dependency-free email helpers shared by the contacts screens (Add, Import).
 *
 * Kept apart from ImportModal so the Add Contact dialog does not pull papaparse into the
 * contacts page bundle just to validate one address.
 */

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

/** Splits a comma-separated tags field into clean tags, as Add and Edit both save them. */
export function parseTagList(raw: string): string[] {
  return raw
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
}

/** The limits the contact action's Zod schema applies to tags, checked here to say which. */
export function tagsError(tags: string[]): string | undefined {
  if (tags.length > 40) return 'A contact can have at most 40 tags.'
  const tooLong = tags.find((tag) => tag.length > 80)
  if (tooLong) return `"${tooLong.slice(0, 20)}…" is too long. Keep each tag under 80 characters.`
  return undefined
}
