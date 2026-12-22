import { describe, expect, it } from 'vitest'
import { isMgdReturnLockedError, MGD_RETURN_LOCKED_MESSAGE, mgdCollectionWriteErrorMessage } from '../returnLock'

describe('MGD return lock errors', () => {
  const raw = 'MGD_RETURN_LOCKED: the MGD return for 2026-08-01 to 2026-10-31 is paid; reopen it before changing its collections.'

  it('recognises the trigger refusal', () => {
    expect(isMgdReturnLockedError(raw)).toBe(true)
    expect(isMgdReturnLockedError('duplicate key value')).toBe(false)
    expect(isMgdReturnLockedError(undefined)).toBe(false)
  })

  it('swaps the trigger text for plain wording and leaves other errors alone', () => {
    expect(mgdCollectionWriteErrorMessage(raw)).toBe(MGD_RETURN_LOCKED_MESSAGE)
    expect(mgdCollectionWriteErrorMessage('timeout')).toBe('timeout')
  })
})
