import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/lib/rota/settings-loader', () => ({
  MANAGER_EMAIL_SETTING_KEY: 'rota_manager_email',
  loadRotaSettings: vi.fn(),
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { loadRotaSettings } from '@/lib/rota/settings-loader'
import { getRotaSettings } from '@/app/actions/rota-settings'
import { getSiteSettings } from '@/app/actions/site-settings'

const mockedPermission = checkUserPermission as unknown as Mock

describe('settings reads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('getRotaSettings refuses someone without a settings permission', async () => {
    mockedPermission.mockResolvedValue(false)
    await expect(getRotaSettings()).rejects.toThrow('Insufficient permissions')
    expect(loadRotaSettings).not.toHaveBeenCalled()
  })

  it('getRotaSettings answers someone with settings manage', async () => {
    mockedPermission.mockImplementation(async (_module: string, action: string) => action === 'manage')
    ;(loadRotaSettings as Mock).mockResolvedValue({ managerEmail: 'm@example.com' })
    await expect(getRotaSettings()).resolves.toEqual({ managerEmail: 'm@example.com' })
  })

  it('getSiteSettings blanks the notification addresses without a settings permission', async () => {
    ;(getCurrentUser as Mock).mockResolvedValue({ user: { id: 'staff-1' }, error: null })
    const single = vi.fn().mockResolvedValue({
      data: { id: 'site-1', name: 'The Anchor', admin_email: 'admin@example.com', cc_email: 'cc@example.com' },
      error: null,
    })
    ;(createClient as Mock).mockResolvedValue({
      from: vi.fn(() => ({ select: vi.fn(() => ({ limit: vi.fn(() => ({ single })) })) })),
    })
    mockedPermission.mockResolvedValue(false)

    const result = await getSiteSettings()

    expect(result.settings).toMatchObject({ name: 'The Anchor', admin_email: null, cc_email: null })

    mockedPermission.mockResolvedValue(true)
    const allowed = await getSiteSettings()
    expect(allowed.settings).toMatchObject({ admin_email: 'admin@example.com', cc_email: 'cc@example.com' })
  })
})
