import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CashingUpService,
  TILL_SENT_CASHUP_DELETE_MESSAGE,
  TILL_SENT_CASHUP_MESSAGE,
} from '@/services/cashing-up.service'

/**
 * A cash-up the till sent is read-only in the management app: every save path goes through
 * CashingUpService.upsertSession, so the refusal sits there (OJ-EPOS spec part 2 section 15.9
 * item 3). A voided day is the way to correct it; nothing is deleted.
 */

type Row = { source?: string } | null

function client(options: { source?: Row; readError?: { message: string } | null; deleted?: boolean }) {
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
      return Promise.resolve({ data: 'session-1', error: null })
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
