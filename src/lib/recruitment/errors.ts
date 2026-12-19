/**
 * Database and provider faults whose raw text means nothing to staff (and can leak table or
 * column names). Messages the recruitment services write themselves, such as "This slot is
 * full", are plain sentences already and are shown as they are.
 */
const SYSTEM_ERROR_PATTERNS = [
  /violates .* constraint/i,
  /duplicate key/i,
  /relation ".*"/i,
  /column .* does not exist/i,
  /syntax error/i,
  /permission denied for/i,
  /invalid input syntax/i,
  /JWT/,
  /fetch failed/i,
  /ECONN|ETIMEDOUT|ENOTFOUND/,
  /statement timeout/i,
  /schema cache/i,
  /JSON object requested/i,
  /storage failed:|download failed:/i,
]

function isSystemError(error: Error): boolean {
  if (error.name === 'PostgrestError' || error.name === 'StorageError' || error.name === 'AuthApiError') return true
  const record = error as unknown as Record<string, unknown>
  if (typeof record.code === 'string' && ('details' in record || 'hint' in record)) return true
  return SYSTEM_ERROR_PATTERNS.some(pattern => pattern.test(error.message))
}

/**
 * The message a recruitment action returns for a failure: the service's own sentence when it
 * wrote one, otherwise the plain fallback (and the raw fault goes to the server log).
 */
export function recruitmentErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message && !isSystemError(error)) {
    return error.message
  }
  if (error) {
    console.error(`[recruitment] ${fallback}`, error)
  }
  return fallback
}
