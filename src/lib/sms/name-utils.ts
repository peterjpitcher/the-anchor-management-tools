const PLACEHOLDER_NAMES = new Set([
  'unknown',
  'guest',
  'customer',
  'client',
  'user',
  'admin',
])

export function isPlaceholderName(value: string | null | undefined): boolean {
  const cleaned = value?.trim().toLowerCase()
  return !cleaned || PLACEHOLDER_NAMES.has(cleaned)
}

export function getSmartFirstName(firstName: string | null | undefined): string {
  const trimmed = firstName?.trim() || ''
  return isPlaceholderName(trimmed) ? 'there' : trimmed
}

export function buildSmartFullName(
  firstName: string | null | undefined,
  lastName: string | null | undefined
): string {
  const smartFirst = isPlaceholderName(firstName) ? '' : (firstName?.trim() || '')
  const smartLast = isPlaceholderName(lastName) ? '' : (lastName?.trim() || '')
  const full = [smartFirst, smartLast].filter(Boolean).join(' ')
  return full || 'Customer'
}

/**
 * A first name fit to print after "Hi": a name typed all in capitals or all in lower case
 * ("KATHRYN", "christian") is given a leading capital on each part. A name that already mixes
 * cases ("McKee", "DeShawn") is left exactly as the guest typed it.
 */
export function getPresentableFirstName(firstName: string | null | undefined): string {
  const name = getSmartFirstName(firstName)
  if (name === 'there') return name
  const oneCase = name === name.toUpperCase() || name === name.toLowerCase()
  if (!oneCase) return name
  return name
    .toLowerCase()
    .replace(/(^|[\s'-])(\p{L})/gu, (_match, lead: string, letter: string) => `${lead}${letter.toUpperCase()}`)
}
