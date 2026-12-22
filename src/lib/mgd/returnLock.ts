/**
 * The database refuses any write to an MGD collection whose date falls in a submitted or paid
 * return (trigger mgd_collection_return_lock, migration 20261222101838). The app checks first and
 * says so itself; this turns the database's refusal, if a status change lands between that check
 * and the write, into the same plain wording instead of the raw Postgres text.
 */
const MGD_RETURN_LOCKED = 'MGD_RETURN_LOCKED'

export const MGD_RETURN_LOCKED_MESSAGE =
  'That MGD return has been submitted or paid, so its collections cannot be changed. Reopen the return first.'

export function isMgdReturnLockedError(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.includes(MGD_RETURN_LOCKED)
}

/** The message to show for a failed collection write. */
export function mgdCollectionWriteErrorMessage(message: string): string {
  return isMgdReturnLockedError(message) ? MGD_RETURN_LOCKED_MESSAGE : message
}
