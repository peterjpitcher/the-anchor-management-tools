import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { findShiftForClockIn, pickShiftForClockIn, type LinkableShift } from '@/lib/timeclock/clock-core'

// Matching a clock-in to its rota shift compares real instants, and looks at the London dates
// either side of the work date, so a clock-in near midnight finds its shift.

function shift(id: string, shiftDate: string, start: string, end: string, overnight = false): LinkableShift {
  return { id, shift_date: shiftDate, start_time: `${start}:00`, end_time: `${end}:00`, is_overnight: overnight }
}

describe('pickShiftForClockIn', () => {
  it('links a clock-in just after midnight to the shift that started late the evening before', () => {
    // 00:20 GMT on Sunday 13 December; the shift started at 23:30 on Saturday 12 December.
    const picked = pickShiftForClockIn(
      [shift('late', '2026-12-12', '23:30', '03:00', true)],
      new Date('2026-12-13T00:20:00Z'),
    )
    expect(picked?.id).toBe('late')
  })

  it('links an early clock-in just before midnight to a shift starting just after it', () => {
    const picked = pickShiftForClockIn(
      [shift('night', '2026-12-13', '00:30', '06:00')],
      new Date('2026-12-12T23:45:00Z'),
    )
    expect(picked?.id).toBe('night')
  })

  it('picks the closest start and ignores anything over two hours away', () => {
    const shifts = [
      shift('lunch', '2026-12-12', '11:00', '15:00'),
      shift('evening', '2026-12-12', '17:00', '23:00'),
      shift('next-day', '2026-12-13', '17:00', '23:00'),
    ]
    expect(pickShiftForClockIn(shifts, new Date('2026-12-12T16:40:00Z'))?.id).toBe('evening')
    expect(pickShiftForClockIn(shifts, new Date('2026-12-12T08:30:00Z'))).toBeNull()
  })

  it('reads shift starts in London time across the clocks going forward', () => {
    // Sunday 28 March 2027, BST from 01:00 GMT. A 09:00 start is 08:00 UTC.
    const shifts = [shift('sunday', '2027-03-28', '09:00', '17:00')]
    expect(pickShiftForClockIn(shifts, new Date('2027-03-28T08:05:00Z'))?.id).toBe('sunday')
  })
})

describe('findShiftForClockIn', () => {
  it('asks for shifts on the day before, the work date and the day after', async () => {
    const calls: Array<[string, ...unknown[]]> = []
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'gte', 'lte']) {
      chain[method] = (...args: unknown[]) => {
        calls.push([method, ...args])
        return chain
      }
    }
    chain.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [shift('late', '2026-12-12', '23:30', '03:00', true)], error: null }).then(resolve)
    vi.mocked(createAdminClient).mockReturnValue({ from: () => chain } as never)

    const found = await findShiftForClockIn('emp-1', '2026-12-13', new Date('2026-12-13T00:20:00Z'))

    expect(found).toEqual({ ok: true, shift: expect.objectContaining({ id: 'late' }) })
    expect(calls).toContainEqual(['gte', 'shift_date', '2026-12-12'])
    expect(calls).toContainEqual(['lte', 'shift_date', '2026-12-14'])
    expect(calls).toContainEqual(['eq', 'status', 'scheduled'])
  })
})
