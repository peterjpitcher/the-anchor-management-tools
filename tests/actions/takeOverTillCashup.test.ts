import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A16: a manager takes a cash-up day the till sent over by hand. The action checks who may, reads
 * the row with the session client, and only then calls the database function through the admin
 * client; for anyone refused the function is never called.
 */

const state = vi.hoisted(() => ({
  user: { id: 'user-1', email: 'manager@example.test' } as { id: string; email?: string } | null,
  permissions: { manage: true, approve: true } as Record<string, boolean>,
  row: null as unknown,
  readError: null as unknown,
  takeOver: vi.fn(),
  audit: vi.fn(),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  adminClient: { admin: true },
  consoleError: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: state.row, error: state.readError }),
      }
      return chain
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => state.adminClient }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: async () => ({ user: state.user }) }))
vi.mock('@/services/permission', () => ({
  PermissionService: {
    checkUserPermission: vi.fn(async (_module: string, action: string) => Boolean(state.permissions[action])),
  },
}))
vi.mock('@/services/cashing-up.service', () => ({
  CashingUpService: { takeOverTillSession: (...args: unknown[]) => state.takeOver(...args) },
}))
vi.mock('next/cache', () => ({ revalidatePath: state.revalidatePath, revalidateTag: state.revalidateTag }))
// The audit row is written by till_cashup_take_over itself, in the same transaction (LA18, A4). The
// action only gathers the request details for it.
vi.mock('@/services/audit', () => ({
  AuditService: {
    logAuditEventOrThrow: (...args: unknown[]) => state.audit(...args),
    requestContext: async () => ({ ip_address: '203.0.113.9', user_agent: 'Fixture browser', additional_info: {} }),
  },
}))

import { takeOverTillCashup } from '@/app/actions/cashing-up'

const tillRow = (over: Record<string, unknown> = {}) => ({
  id: 'session-1',
  status: 'submitted',
  source: 'oj_epos',
  voided_at: null,
  till_reference: 'c0de0000-0000-4000-8000-000000000006',
  ...over,
})

beforeEach(() => {
  state.user = { id: 'user-1', email: 'manager@example.test' }
  state.permissions = { manage: true, approve: true }
  state.row = tillRow()
  state.readError = null
  state.takeOver.mockReset()
  state.takeOver.mockResolvedValue({ id: 'session-1' })
  state.audit.mockReset()
  state.audit.mockResolvedValue(undefined)
  state.revalidatePath.mockReset()
  state.revalidateTag.mockReset()
  state.consoleError.mockReset()
  vi.spyOn(console, 'error').mockImplementation(state.consoleError)
})

const call = (reason = 'Counted wrongly at close') => takeOverTillCashup({ sessionId: 'session-1', reason })

describe('takeOverTillCashup refusals never reach the database function', () => {
  it('no user: Unauthorized', async () => {
    state.user = null
    expect(await call()).toEqual({ success: false, error: 'Unauthorized' })
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('no manage permission: Forbidden', async () => {
    state.permissions = { manage: false, approve: true }
    expect(await call()).toEqual({ success: false, error: 'Forbidden' })
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('an empty or blank reason', async () => {
    for (const reason of ['', '   ']) {
      expect(await call(reason)).toEqual({ success: false, error: 'Give a reason for taking this day over by hand.' })
    }
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('no row: Session not found', async () => {
    state.row = null
    expect(await call()).toEqual({ success: false, error: 'Session not found' })
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('a hand-entered row', async () => {
    state.row = tillRow({ source: 'manual' })
    expect(await call()).toEqual({ success: false, error: 'This day was not sent by the till.' })
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('a locked row', async () => {
    state.row = tillRow({ status: 'locked' })
    expect(await call()).toEqual({ success: false, error: 'Unlock this day first.' })
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('an approved row without approve permission', async () => {
    state.row = tillRow({ status: 'approved' })
    state.permissions = { manage: true, approve: false }
    expect(await call()).toEqual({
      success: false,
      error: 'Approved days can only be taken over by users with approve permission',
    })
    expect(state.takeOver).not.toHaveBeenCalled()
  })

  it('a failed read of the row (failing dependency)', async () => {
    state.readError = { message: 'read failed' }
    const result = await call()
    expect(result.success).toBe(false)
    expect(result.error).toBe('read failed')
    expect(state.takeOver).not.toHaveBeenCalled()
  })
})

describe('takeOverTillCashup', () => {
  it('takes a submitted till-sent day over through the admin client, passing the audit details to the function', async () => {
    expect(await call('  Counted wrongly at close  ')).toEqual({ success: true })
    expect(state.takeOver).toHaveBeenCalledWith(state.adminClient, 'session-1', 'user-1', 'Counted wrongly at close', 'submitted', {
      user_email: 'manager@example.test',
      ip_address: '203.0.113.9',
      user_agent: 'Fixture browser',
      additional_info: {},
    })
    // No second audit row from the action: the function wrote it inside the take-over (LA18, A4).
    expect(state.audit).not.toHaveBeenCalled()
    expect(state.revalidatePath).toHaveBeenCalledWith('/cashing-up')
    expect(state.revalidateTag).toHaveBeenCalledWith('dashboard', { expire: 0 })
  })

  it('takes an approved day over for a user with approve permission, passing the status it checked', async () => {
    state.row = tillRow({ status: 'approved' })
    expect(await call()).toEqual({ success: true })
    expect(state.takeOver).toHaveBeenCalledWith(state.adminClient, 'session-1', 'user-1', 'Counted wrongly at close', 'approved', expect.any(Object))
  })

  it('answers with the error when the database function fails (failing dependency)', async () => {
    state.takeOver.mockRejectedValue(new Error('This day changed while you were taking it over. Refresh the page and try again.'))
    expect(await call()).toEqual({
      success: false,
      error: 'This day changed while you were taking it over. Refresh the page and try again.',
    })
    expect(state.audit).not.toHaveBeenCalled()
    expect(state.revalidatePath).not.toHaveBeenCalled()
  })

  it('a failed audit insert fails the whole take-over, which the function rolls back (failing dependency)', async () => {
    // till_cashup_take_over raises when its audit insert fails, so the day stays as the till sent it.
    state.takeOver.mockRejectedValue(new Error('audit down'))
    const result = await call()
    expect(result).toEqual({ success: false, error: 'audit down' })
    expect(state.revalidatePath).not.toHaveBeenCalled()
    expect(state.consoleError).toHaveBeenCalled()
  })
})
