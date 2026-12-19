import { describe, expect, it } from 'vitest'
import { cashupDatabaseError } from '@/lib/cashing-up/database-error'

describe('cashupDatabaseError', () => {
  it('shows a database refusal without its code', () => {
    const error = cashupDatabaseError({ message: 'CASHUP_PERMISSION: this day is approved. Only someone who can approve cash-ups can change it.' })
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('This day is approved. Only someone who can approve cash-ups can change it.')
    expect((cashupDatabaseError({ message: 'CASHUP_WORKFLOW: only a draft cash-up can be deleted. Void it instead.' }) as Error).message)
      .toBe('Only a draft cash-up can be deleted. Void it instead.')
  })

  it('passes anything else on unchanged', () => {
    const other = { message: 'duplicate key', code: '23505' }
    expect(cashupDatabaseError(other)).toBe(other)
    expect(cashupDatabaseError(null)).toBeNull()
  })
})
