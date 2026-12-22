import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: vi.fn(async () => ({ user: { id: 'u1' } })) }))
vi.mock('@/services/permission', () => ({ PermissionService: { checkUserPermission: vi.fn() } }))
vi.mock('@/services/private-bookings', () => ({
  PrivateBookingService: { fetchPrivateBookings: vi.fn(), fetchPrivateBookingsForCalendar: vi.fn() },
}))

import { fetchPrivateBookings } from '@/app/actions/private-bookings-dashboard'
import { PermissionService } from '@/services/permission'
import { PrivateBookingService } from '@/services/private-bookings'

function grant(actions: string[]) {
  vi.mocked(PermissionService.checkUserPermission).mockImplementation(async (_module, action) => actions.includes(action))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(PrivateBookingService.fetchPrivateBookings).mockResolvedValue({
    data: [{ id: 'b1', gross_total: 1440, deposit_amount: 250, total_amount: 1200, balance_remaining: 640 } as never],
    totalCount: 1,
    attentionCount: 0,
  })
})

describe('private bookings list: who sees the money', () => {
  it('strips the money for staff with view but not view_pricing', async () => {
    grant(['view'])
    const result = await fetchPrivateBookings({})
    if (!('data' in result) || !result.data) throw new Error('expected rows')
    expect(result.data[0]).toMatchObject({ pricing_hidden: true, deposit_amount: 0, total_amount: 0 })
    expect(result.data[0].gross_total).toBeUndefined()
    expect(result.data[0].balance_remaining).toBeUndefined()
  })

  it('keeps the money for view_pricing', async () => {
    grant(['view', 'view_pricing'])
    const result = await fetchPrivateBookings({})
    if (!('data' in result) || !result.data) throw new Error('expected rows')
    expect(result.data[0].gross_total).toBe(1440)
  })

  it('lets a manage-only user list bookings, as the page does, with the money', async () => {
    grant(['manage'])
    const result = await fetchPrivateBookings({})
    if (!('data' in result) || !result.data) throw new Error('expected rows')
    expect(result.data[0].gross_total).toBe(1440)
  })

  it('refuses a user with neither view nor manage', async () => {
    grant(['view_pricing'])
    expect(await fetchPrivateBookings({})).toEqual({ error: 'You do not have permission to view private bookings' })
  })
})
