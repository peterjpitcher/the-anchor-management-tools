import { beforeEach, describe, expect, it, vi } from 'vitest'

// Nobody is blocked by right to work here; that has its own tests.
vi.mock('@/lib/employees/right-to-work-loader', () => ({
  loadRightToWorkVerdicts: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map() })),
  loadRightToWorkVerdictsByIds: vi.fn(async () => ({ ok: true, enforceForEveryone: false, verdicts: new Map(), people: new Map() })),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/rota/last-working-day-guard', () => ({ shiftAfterLastWorkingDayRefusal: vi.fn().mockResolvedValue(null) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('next/server', () => ({ after: vi.fn() }))

import { moveShift, updateShift } from '@/app/actions/rota'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'

const LOADED_AT = '2026-12-18T10:15:30.123456+00:00'
const CHANGED_AT = '2026-12-18T10:20:00.000001+00:00'
const CONFLICT = 'This shift was changed by someone else. Refresh to see the latest version.'

const CURRENT = {
  id: 'shift-1',
  week_id: 'week-1',
  employee_id: 'emp-1',
  is_open_shift: false,
  status: 'scheduled',
  shift_date: '2026-12-21',
  name: null,
  start_time: '17:00:00',
  end_time: '23:00:00',
  unpaid_break_minutes: 0,
  department: 'bar',
  notes: null,
  is_overnight: false,
  acceptance_status: 'accepted',
  acceptance_decided_at: null,
  acceptance_decided_by: null,
  acceptance_note: null,
  auto_accept_reason: null,
  auto_accept_warning_sent_at: null,
  rate_multiplier: null,
  rate_override: null,
  premium_reason: null,
  premium_start_time: null,
  premium_end_time: null,
  updated_at: LOADED_AT,
}

type RpcEntry = { ref: string; shift_id: string | null; expected_updated_at: string | null; values: Record<string, unknown> }

/** The cookie client: reads the shift being edited (and the week, for a move). */
function sessionClient(current: Record<string, unknown>) {
  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }) },
    from: vi.fn((table: string) => ({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({
            data: table === 'rota_weeks' ? { week_start: '2026-12-21' } : current,
            error: null,
          }),
        }),
      }),
    })),
  }
}

/** The admin client: the guarded RPC answers with `rpcResult`, and the re-read returns the shift. */
function adminClient(rpcResult: Record<string, unknown>) {
  const calls: RpcEntry[][] = []
  const rpc = vi.fn((name: string, args: { p_shifts: RpcEntry[] }) => {
    if (name === 'write_rota_shifts_with_leave_guard') calls.push(args.p_shifts)
    return Promise.resolve({ data: rpcResult, error: null })
  })
  const from = vi.fn(() => ({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        single: vi.fn().mockResolvedValue({ data: { ...CURRENT, updated_at: CHANGED_AT }, error: null }),
      }),
    }),
  }))
  return { client: { rpc, from }, calls }
}

const WRITTEN = { status: 'written', shifts: [{ ref: 'shift', shift_id: 'shift-1' }], conflicts: [], reason: null }

describe('two managers editing the same shift', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkUserPermission).mockResolvedValue(true)
  })

  it('refuses an edit when the shift changed after the editor loaded it, without writing', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient({ ...CURRENT, updated_at: CHANGED_AT }) as never)
    const admin = adminClient(WRITTEN)
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    const result = await updateShift('shift-1', { notes: 'Cover the bar' }, { expectedUpdatedAt: LOADED_AT })

    expect(result).toEqual({ success: false, error: CONFLICT })
    expect(admin.calls).toHaveLength(0)
  })

  it('passes the loaded updated_at to the guarded write, which re-checks it in the transaction', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient(CURRENT) as never)
    // A second manager saved between our read and our write: the RPC catches it.
    const admin = adminClient({ status: 'stale', shifts: [], conflicts: [], reason: 'shift_changed', ref: 'shift' })
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    const result = await updateShift('shift-1', { notes: 'Cover the bar' }, { expectedUpdatedAt: LOADED_AT })

    expect(result).toEqual({ success: false, error: CONFLICT })
    expect(admin.calls).toHaveLength(1)
    expect(admin.calls[0]![0]!.expected_updated_at).toBe(LOADED_AT)
  })

  it('saves when nobody else has changed the shift', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient(CURRENT) as never)
    const admin = adminClient(WRITTEN)
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    const result = await updateShift('shift-1', { notes: 'Cover the bar' }, { expectedUpdatedAt: LOADED_AT })

    expect(result.success).toBe(true)
    expect(admin.calls[0]![0]!.values).toEqual({ notes: 'Cover the bar' })
  })

  it('still saves without an expected time (older callers), and sends none to the RPC', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient(CURRENT) as never)
    const admin = adminClient(WRITTEN)
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    const result = await updateShift('shift-1', { notes: 'Cover the bar' })

    expect(result.success).toBe(true)
    expect(admin.calls[0]![0]!.expected_updated_at).toBeNull()
  })

  it('sets is_overnight from the times, whatever the client sent', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient(CURRENT) as never)
    const admin = adminClient(WRITTEN)
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    await updateShift('shift-1', { start_time: '18:00', end_time: '00:00', is_overnight: false })
    expect(admin.calls[0]![0]!.values.is_overnight).toBe(true)

    await updateShift('shift-1', { start_time: '09:00', end_time: '17:00', is_overnight: true })
    expect(admin.calls[1]![0]!.values.is_overnight).toBe(false)
  })

  it('refuses a drag when the shift changed after the grid loaded it', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient({ ...CURRENT, updated_at: CHANGED_AT }) as never)
    const admin = adminClient(WRITTEN)
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    const result = await moveShift('shift-1', 'emp-2', '2026-12-22', { expectedUpdatedAt: LOADED_AT })

    expect(result).toEqual({ success: false, error: CONFLICT })
    expect(admin.calls).toHaveLength(0)
  })

  it('passes the loaded updated_at through on a drag', async () => {
    vi.mocked(createClient).mockResolvedValue(sessionClient(CURRENT) as never)
    const admin = adminClient(WRITTEN)
    vi.mocked(createAdminClient).mockReturnValue(admin.client as never)

    const result = await moveShift('shift-1', 'emp-2', '2026-12-22', { expectedUpdatedAt: LOADED_AT })

    expect(result.success).toBe(true)
    expect(admin.calls[0]![0]!.expected_updated_at).toBe(LOADED_AT)
  })
})
