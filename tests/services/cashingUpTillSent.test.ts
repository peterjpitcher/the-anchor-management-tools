import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  CashingUpService,
  CASHUP_DELETE_DRAFT_ONLY_MESSAGE,
  TILL_SENT_CASHUP_DELETE_MESSAGE,
  TILL_SENT_CASHUP_MESSAGE,
  TILL_TAKEN_OVER_DELETE_MESSAGE,
  TILL_TAKEOVER_MESSAGES,
  TILL_TAKEN_OVER_SAVE_MESSAGES,
} from '@/services/cashing-up.service'

// The save of a day taken over by hand goes through a service-role-only function (LA18, A1).
const admin = vi.hoisted(() => ({ rpc: vi.fn(), error: null as { message: string } | null }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (name: string, args: unknown) => {
      admin.rpc(name, args)
      return Promise.resolve(admin.error ? { data: null, error: admin.error } : { data: 'session-1', error: null })
    },
  }),
}))

/**
 * A cash-up the till sent is read-only in the management app: every save path goes through
 * CashingUpService.upsertSession, so the refusal sits there (OJ-EPOS spec part 2 section 15.9
 * item 3). A voided day is the way to correct it; nothing is deleted.
 */

type Row = { source?: string; till_taken_over_at?: string | null; till_count_includes_float?: boolean | null } | null

function client(options: {
  source?: Row
  readError?: { message: string } | null
  deleted?: boolean
  rpcError?: { message: string } | null
}) {
  const calls = { rpc: vi.fn(), delete: vi.fn(), reads: [] as string[], deleteFilters: [] as Array<[string, unknown]> }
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
        eq: (column: string, value: unknown) => {
          calls.deleteFilters.push([column, value])
          return del
        },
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

describe('upsertSession on a day taken over by hand (LA18, A1)', () => {
  const takenOver = { source: 'manual', till_taken_over_at: '2026-12-04T10:00:00+00:00', till_count_includes_float: true }
  const handDto = {
    ...dto,
    paymentBreakdowns: [
      // The screen's own figure, which the server must not trust: it works the cash out itself.
      { paymentTypeCode: 'CASH', paymentTypeLabel: 'Cash', expectedAmount: 501.5, countedAmount: 400 },
      { paymentTypeCode: 'CARD', paymentTypeLabel: 'Card', expectedAmount: 2775.1, countedAmount: 2775.1 },
    ],
    cashCounts: [{ denomination: 50, totalAmount: 500 }],
  }

  it('saves through till_cashup_save_taken_over with the admin client and the float choice, never the plain RPC', async () => {
    admin.rpc.mockReset()
    admin.error = null
    const { supabase, calls } = client({ source: takenOver })
    await CashingUpService.upsertSession(supabase, { ...handDto, cashCountIncludesFloat: false }, 'user-1', 'session-1')
    expect(calls.rpc).not.toHaveBeenCalled()
    expect(admin.rpc).toHaveBeenCalledTimes(1)
    const [name, args] = admin.rpc.mock.calls[0]
    expect(name).toBe('till_cashup_save_taken_over')
    expect(args).toMatchObject({
      p_session_id: 'session-1',
      p_status: 'draft',
      p_user_id: 'user-1',
      p_count_includes_float: false,
      p_cash_counts: [{ denomination: 50, quantity: 10, total_amount: 500 }],
    })
  })

  it('keeps the choice stored on the row when the save does not say', async () => {
    admin.rpc.mockReset()
    admin.error = null
    const { supabase } = client({ source: takenOver })
    await CashingUpService.upsertSession(supabase, handDto, 'user-1', 'session-1')
    expect(admin.rpc.mock.calls[0][1]).toMatchObject({ p_count_includes_float: true })
  })

  it.each(Object.entries(TILL_TAKEN_OVER_SAVE_MESSAGES))('turns TILL_CASHUP_SAVE:%s into its sentence', async (reason, sentence) => {
    admin.rpc.mockReset()
    admin.error = { message: `TILL_CASHUP_SAVE:${reason}` }
    const { supabase } = client({ source: takenOver })
    await expect(CashingUpService.upsertSession(supabase, handDto, 'user-1', 'session-1')).rejects.toThrow(sentence)
    admin.error = null
  })

  // LA18 follow-up: the till already sent this day's negative category (a day of net refunds);
  // refusing it would leave the day unsaveable once taken over.
  it('accepts a negative sales category on a day taken over from the till', async () => {
    admin.rpc.mockReset()
    admin.error = null
    const { supabase } = client({ source: takenOver })
    await CashingUpService.upsertSession(
      supabase,
      { ...handDto, salesBreakdowns: [{ salesCategory: 'drinks_sales', amount: 120 }, { salesCategory: 'other_sales', amount: -17 }] },
      'user-1',
      'session-1',
    )
    expect(admin.rpc.mock.calls[0][1]).toMatchObject({
      p_sales_breakdowns: [
        { sales_category: 'drinks_sales', amount: 120 },
        { sales_category: 'food_sales', amount: 0 },
        { sales_category: 'other_sales', amount: -17 },
      ],
    })
  })

  it('still refuses a negative sales category on a staff-entered day', async () => {
    const { supabase, calls } = client({ source: { source: 'manual', till_taken_over_at: null } })
    await expect(
      CashingUpService.upsertSession(supabase, { ...handDto, salesBreakdowns: [{ salesCategory: 'other_sales', amount: -17 }] }, 'user-1', 'session-1'),
    ).rejects.toThrow('Sales split values must be valid positive numbers')
    expect(calls.rpc).not.toHaveBeenCalled()
  })

  it('still refuses a negative sales category on a new day', async () => {
    const { supabase, calls } = client({})
    await expect(
      CashingUpService.upsertSession(supabase, { ...handDto, salesBreakdowns: [{ salesCategory: 'other_sales', amount: -17 }] }, 'user-1'),
    ).rejects.toThrow('Sales split values must be valid positive numbers')
    expect(calls.rpc).not.toHaveBeenCalled()
  })

  it('says plainly when the count is below the float', () => {
    expect(TILL_TAKEN_OVER_SAVE_MESSAGES.count_below_float).toBe(
      'The count is less than the till float. Count the whole drawer, float included, or untick "My count includes the till float".'
    )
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

describe('deleteSession on a day past draft', () => {
  it('deletes only a draft, and says to void any other day', async () => {
    const { supabase, calls } = client({ source: { source: 'manual' }, deleted: false })
    await expect(CashingUpService.deleteSession(supabase, 'session-1')).rejects.toThrow(CASHUP_DELETE_DRAFT_ONLY_MESSAGE)
    expect(calls.deleteFilters).toContainEqual(['status', 'draft'])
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
      p_audit: null,
    })
    expect(session).toEqual({ id: 'session-1', status: 'draft' })
  })

  it('passes the request details for the audit row the function writes (LA18, A4)', async () => {
    const { supabase, calls } = client({})
    const audit = { user_email: 'manager@example.test', ip_address: '203.0.113.9', user_agent: 'Fixture browser', additional_info: {} }
    await CashingUpService.takeOverTillSession(supabase, 'session-1', 'user-1', 'Counted wrongly', 'submitted', audit)
    expect(calls.rpc).toHaveBeenCalledWith('till_cashup_take_over', expect.objectContaining({ p_audit: audit }))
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

describe('upsertSession after the till cash-up go-live date (TILL_CASHUP_FROM)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('refuses a new hand cash-up on or after the go-live date, without calling the RPC', async () => {
    vi.stubEnv('TILL_CASHUP_FROM', '2027-01-01')
    const { supabase, calls } = client({})
    await expect(
      CashingUpService.upsertSession(supabase, { ...dto, sessionDate: '2027-01-01' }, 'user-1'),
    ).rejects.toThrow('From 1 January 2027 the till sends each day\'s cash-up')
    await expect(CashingUpService.upsertSession(supabase, { ...dto, sessionDate: '2027-02-14' }, 'user-1')).rejects.toThrow(
      'Close the day on the till',
    )
    expect(calls.rpc).not.toHaveBeenCalled()
  })

  it('still allows a day before go-live, and an edit of a hand row that already exists', async () => {
    vi.stubEnv('TILL_CASHUP_FROM', '2027-01-01')
    const { supabase, calls } = client({ source: { source: 'manual' } })
    await CashingUpService.upsertSession(supabase, { ...dto, sessionDate: '2026-12-31' }, 'user-1')
    await CashingUpService.upsertSession(supabase, { ...dto, sessionDate: '2027-01-02' }, 'user-1', 'session-1')
    expect(calls.rpc).toHaveBeenCalledTimes(2)
  })

  it('changes nothing when the setting is unset or not a real date', async () => {
    vi.stubEnv('TILL_CASHUP_FROM', '2027-02-30')
    const { supabase, calls } = client({})
    await CashingUpService.upsertSession(supabase, { ...dto, sessionDate: '2027-03-01' }, 'user-1')
    vi.stubEnv('TILL_CASHUP_FROM', '')
    await CashingUpService.upsertSession(supabase, { ...dto, sessionDate: '2027-03-01' }, 'user-1')
    expect(calls.rpc).toHaveBeenCalledTimes(2)
  })
})
