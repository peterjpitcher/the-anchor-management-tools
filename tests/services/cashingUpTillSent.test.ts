import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CashingUpService,
  TILL_SENT_CASHUP_DELETE_MESSAGE,
  TILL_SENT_CASHUP_MESSAGE,
  TILL_TAKEN_OVER_DELETE_MESSAGE,
  TILL_TAKEOVER_MESSAGES,
} from '@/services/cashing-up.service'

/**
 * A cash-up the till sent is read-only in the management app: every save path goes through
 * CashingUpService.upsertSession, so the refusal sits there (OJ-EPOS spec part 2 section 15.9
 * item 3). A voided day is the way to correct it; nothing is deleted.
 */

type Row = { source?: string; till_taken_over_at?: string | null } | null

function client(options: {
  source?: Row
  readError?: { message: string } | null
  deleted?: boolean
  rpcError?: { message: string } | null
}) {
  const calls = { rpc: vi.fn(), delete: vi.fn(), reads: [] as string[] }
  const readChain = {
    select: (columns: string) => {
      calls.reads.push(columns)
      return readChain
    },
    eq: () => readChain,
    // The first read is the source check; the later ones are getSession's.
    maybeSingle: async () => ({ data: options.source ?? null, error: options.readError ?? null }),
    single: async () => ({ data: { id: 'session-1', status: 'draft' }, error: null }),
    delete: () => {
      calls.delete()
      const del = {
        eq: () => del,
        neq: () => del,
        select: () => del,
        maybeSingle: async () => ({ data: options.deleted === false ? null : { id: 'session-1' }, error: null }),
      }
      return del
    },
  }
  const supabase = {
    from: () => readChain,
    rpc: (name: string, args: unknown) => {
      calls.rpc(name, args)
      return Promise.resolve(options.rpcError ? { data: null, error: options.rpcError } : { data: 'session-1', error: null })
    },
  } as unknown as SupabaseClient
  return { supabase, calls }
}

const dto = {
  siteId: 'site-1',
  sessionDate: '2026-11-28',
  status: 'draft' as const,
  paymentBreakdowns: [],
  cashCounts: [],
}

describe('upsertSession on a till-sent cash-up', () => {
  it('throws the till-sent message and never calls the RPC', async () => {
    const { supabase, calls } = client({ source: { source: 'oj_epos' } })
    await expect(CashingUpService.upsertSession(supabase, dto, 'user-1', 'session-1')).rejects.toThrow(TILL_SENT_CASHUP_MESSAGE)
    expect(calls.rpc).not.toHaveBeenCalled()
  })

  it('calls the RPC as before for a hand-entered row', async () => {
    const { supabase, calls } = client({ source: { source: 'manual' } })
    await CashingUpService.upsertSession(supabase, dto, 'user-1', 'session-1')
    expect(calls.rpc).toHaveBeenCalledWith('upsert_cashup_session_atomic', expect.objectContaining({ p_existing_id: 'session-1' }))
  })

  it('does not read the source for a new cash-up', async () => {
    const { supabase, calls } = client({ source: { source: 'oj_epos' } })
    await CashingUpService.upsertSession(supabase, dto, 'user-1')
    expect(calls.rpc).toHaveBeenCalledTimes(1)
    expect(calls.reads).not.toContain('source')
  })

  it('throws when the source cannot be read, and never calls the RPC', async () => {
    const { supabase, calls } = client({ readError: { message: 'read failed' } })
    await expect(CashingUpService.upsertSession(supabase, dto, 'user-1', 'session-1')).rejects.toEqual({ message: 'read failed' })
    expect(calls.rpc).not.toHaveBeenCalled()
  })
})

describe('deleteSession on a till-sent cash-up', () => {
  it('throws and deletes nothing', async () => {
    const { supabase, calls } = client({ source: { source: 'oj_epos' } })
    await expect(CashingUpService.deleteSession(supabase, 'session-1')).rejects.toThrow(TILL_SENT_CASHUP_DELETE_MESSAGE)
    expect(calls.delete).not.toHaveBeenCalled()
  })

  it('deletes a hand-entered row as before', async () => {
    const { supabase, calls } = client({ source: { source: 'manual' } })
    await expect(CashingUpService.deleteSession(supabase, 'session-1')).resolves.toEqual({ id: 'session-1' })
    expect(calls.delete).toHaveBeenCalledTimes(1)
  })

  it('throws when the source cannot be read, and deletes nothing', async () => {
    const { supabase, calls } = client({ readError: { message: 'read failed' } })
    await expect(CashingUpService.deleteSession(supabase, 'session-1')).rejects.toEqual({ message: 'read failed' })
    expect(calls.delete).not.toHaveBeenCalled()
  })
})

describe('deleteSession on a day taken over by hand', () => {
  it('throws and deletes nothing', async () => {
    const { supabase, calls } = client({ source: { source: 'manual', till_taken_over_at: '2026-12-04T10:00:00+00:00' } })
    await expect(CashingUpService.deleteSession(supabase, 'session-1')).rejects.toThrow(TILL_TAKEN_OVER_DELETE_MESSAGE)
    expect(calls.delete).not.toHaveBeenCalled()
    expect(calls.reads).toContain('source, till_taken_over_at')
  })

  it('still deletes a plain hand-entered row', async () => {
    const { supabase, calls } = client({ source: { source: 'manual', till_taken_over_at: null } })
    await expect(CashingUpService.deleteSession(supabase, 'session-1')).resolves.toEqual({ id: 'session-1' })
    expect(calls.delete).toHaveBeenCalledTimes(1)
  })
})

describe('takeOverTillSession', () => {
  it('calls the function with the id, the user, the reason and the expected status, and returns the session', async () => {
    const { supabase, calls } = client({})
    const session = await CashingUpService.takeOverTillSession(supabase, 'session-1', 'user-1', 'Counted wrongly', 'submitted')
    expect(calls.rpc).toHaveBeenCalledWith('till_cashup_take_over', {
      p_session_id: 'session-1',
      p_user_id: 'user-1',
      p_reason: 'Counted wrongly',
      p_expected_status: 'submitted',
    })
    expect(session).toEqual({ id: 'session-1', status: 'draft' })
  })

  it.each(Object.entries(TILL_TAKEOVER_MESSAGES))('turns TILL_CASHUP_TAKEOVER:%s into its sentence', async (reason, sentence) => {
    const { supabase } = client({ rpcError: { message: `TILL_CASHUP_TAKEOVER:${reason}` } })
    await expect(CashingUpService.takeOverTillSession(supabase, 'session-1', 'user-1', 'r', 'submitted')).rejects.toThrow(sentence)
  })

  it('throws any other database error as it is', async () => {
    const error = { message: 'connection reset', code: '08006' }
    const { supabase } = client({ rpcError: error })
    await expect(CashingUpService.takeOverTillSession(supabase, 'session-1', 'user-1', 'r', 'submitted')).rejects.toEqual(error)
  })

  it('uses the sentences the spec names', () => {
    expect(TILL_TAKEOVER_MESSAGES.locked).toBe('Unlock this day first.')
    expect(TILL_TAKEOVER_MESSAGES.not_till_sent).toBe('This day was not sent by the till.')
    expect(TILL_TAKEOVER_MESSAGES.reason_required).toBe('Give a reason for taking this day over by hand.')
    expect(TILL_TAKEOVER_MESSAGES.changed).toBe('This day changed while you were taking it over. Refresh the page and try again.')
    expect(TILL_SENT_CASHUP_MESSAGE).toBe('This cash-up was sent by the till and cannot be changed here. To correct it, take it over by hand.')
  })
})
