import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), unstable_cache: (fn: () => unknown) => fn, revalidateTag: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { toggleDishActive, toggleIngredientDietaryFlag } from '@/app/actions/menu-management'

function adminWith(row: Record<string, unknown>) {
  const updateEq = vi.fn().mockResolvedValue({ error: null })
  const update = vi.fn().mockReturnValue({ eq: updateEq })
  const single = vi.fn().mockResolvedValue({ data: row, error: null })
  const select = vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ single }) })
  ;(createAdminClient as Mock).mockReturnValue({ from: vi.fn(() => ({ select, update })) })
  return { update }
}

describe('menu toggles set the value the screen asked for', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(checkUserPermission as Mock).mockResolvedValue(true)
    ;(getCurrentUser as Mock).mockResolvedValue({ user: { id: 'user-1', email: 'chef@example.com' }, error: null })
  })

  it('does not flip a dish back when it is already in the target state (double click)', async () => {
    const { update } = adminWith({ is_active: false })

    const result = await toggleDishActive('dish-1', false)

    expect(result).toMatchObject({ success: true })
    expect(update).toHaveBeenCalledWith({ is_active: false })
  })

  it('records who made the change on the audit entry', async () => {
    adminWith({ is_active: true })

    await toggleDishActive('dish-1', false)

    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-1', user_email: 'chef@example.com', resource_id: 'dish-1' }),
    )
  })

  it('adds a dietary flag only once when asked to turn it on', async () => {
    const { update } = adminWith({ dietary_flags: ['vegan'] })

    await toggleIngredientDietaryFlag('ing-1', 'vegan', true)

    expect(update).toHaveBeenCalledWith({ dietary_flags: ['vegan'] })
  })

  it('refuses a non-boolean target', async () => {
    const { update } = adminWith({ is_active: true })
    const result = await toggleDishActive('dish-1', 'yes' as unknown as boolean)
    expect(result).toHaveProperty('error')
    expect(update).not.toHaveBeenCalled()
  })
})
