// The "words on the printed slip" for a voucher type (A19): 1 to 140 characters after trimming, or empty
// to clear. Shared by the server action and the form so both count the same way.

export const SLIP_TEXT_MAX = 140

export type SlipTextResult = { ok: true; value: string | null } | { ok: false; error: string }

export function parseSlipText(input: unknown): SlipTextResult {
  if (input === null || input === undefined) return { ok: true, value: null }
  if (typeof input !== 'string') return { ok: false, error: 'Enter the words as text.' }
  // Line breaks and runs of spaces become one space: the words go to a receipt printer as one plain line.
  const value = input.replace(/\s+/g, ' ').trim()
  if (value === '') return { ok: true, value: null }
  if (value.length > SLIP_TEXT_MAX) {
    return { ok: false, error: `Keep the words on the slip to ${SLIP_TEXT_MAX} characters or fewer.` }
  }
  return { ok: true, value }
}
