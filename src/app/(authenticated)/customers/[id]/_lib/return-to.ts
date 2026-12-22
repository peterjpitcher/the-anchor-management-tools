/**
 * Where "Back to Customers" goes. The list adds `?returnTo=` to its links so staff land back on
 * the page, search and filter they came from. Only a path inside /customers is accepted, so the
 * parameter can never send anyone to another site (`//evil.example`, `/\evil.example`) or to an
 * unrelated part of the app.
 */
export const CUSTOMERS_LIST_HREF = '/customers'

export function safeCustomersReturnTo(value: string | string[] | undefined | null): string {
  const candidate = Array.isArray(value) ? value[0] : value
  if (!candidate) return CUSTOMERS_LIST_HREF
  // Control characters and backslashes can be read as part of a host by some browsers.
  if (/[\u0000-\u001f\u007f\\]/.test(candidate)) return CUSTOMERS_LIST_HREF
  if (candidate.startsWith('//')) return CUSTOMERS_LIST_HREF
  if (!/^\/customers(?:[/?#]|$)/.test(candidate)) return CUSTOMERS_LIST_HREF
  if (candidate.includes('//')) return CUSTOMERS_LIST_HREF
  return candidate
}
