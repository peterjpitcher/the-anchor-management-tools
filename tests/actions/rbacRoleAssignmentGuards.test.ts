import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  checkUserPermission: vi.fn(),
  getPermissionStatus: vi.fn(),
  isSuperAdmin: vi.fn(),
  getAllRoles: vi.fn(),
  getAllPermissions: vi.fn(),
  getRolePermissions: vi.fn(),
  assignRolesToUser: vi.fn(),
  assignPermissionsToRole: vi.fn(),
  existingRoleIds: [] as string[],
  superAdminCount: 2,
}))

vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: mocks.getCurrentUser }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn((_columns: string, options?: { head?: boolean }) => ({
        eq: vi.fn(() =>
          options?.head
            ? Promise.resolve({ count: mocks.superAdminCount, error: null })
            : Promise.resolve({ data: mocks.existingRoleIds.map((role_id) => ({ role_id })), error: null }),
        ),
      })),
    })),
  })),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: () => unknown) => fn }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/services/permission', () => ({
  roleSchema: { safeParse: vi.fn() },
  PermissionService: {
    checkUserPermission: mocks.checkUserPermission,
    getPermissionStatus: mocks.getPermissionStatus,
    isSuperAdmin: mocks.isSuperAdmin,
    getAllRoles: mocks.getAllRoles,
    getAllPermissions: mocks.getAllPermissions,
    getRolePermissions: mocks.getRolePermissions,
    assignRolesToUser: mocks.assignRolesToUser,
    assignPermissionsToRole: mocks.assignPermissionsToRole,
  },
}))

import { assignPermissionsToRole, assignRolesToUser } from '@/app/actions/rbac'

const roles = [
  { id: 'role-super', name: 'super_admin', is_system: true },
  { id: 'role-manager', name: 'manager', is_system: true },
  { id: 'role-bar', name: 'bar_staff', is_system: false },
]

describe('assignRolesToUser guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getCurrentUser.mockResolvedValue({ user: { id: 'acting', email: 'a@example.com' }, error: null })
    mocks.checkUserPermission.mockResolvedValue(true)
    mocks.getAllRoles.mockResolvedValue(roles)
    mocks.assignRolesToUser.mockResolvedValue({ oldRoles: [], newRoles: [] })
    mocks.existingRoleIds = []
    mocks.superAdminCount = 2
  })

  it('lets a manager change custom roles', async () => {
    mocks.isSuperAdmin.mockResolvedValue(false)
    mocks.existingRoleIds = ['role-bar']
    await expect(assignRolesToUser('target', [])).resolves.toEqual({ success: true })
    expect(mocks.isSuperAdmin).not.toHaveBeenCalled()
  })

  it('refuses a non-super-admin granting super_admin', async () => {
    mocks.isSuperAdmin.mockResolvedValue(false)
    await expect(assignRolesToUser('target', ['role-super'])).resolves.toEqual({
      error: 'Only a super admin can add or remove system roles',
    })
    expect(mocks.assignRolesToUser).not.toHaveBeenCalled()
  })

  it('refuses a non-super-admin removing a system role', async () => {
    mocks.isSuperAdmin.mockResolvedValue(false)
    mocks.existingRoleIds = ['role-manager']
    const result = await assignRolesToUser('target', [])
    expect(result).toEqual({ error: 'Only a super admin can add or remove system roles' })
  })

  it('refuses removing your own super_admin role', async () => {
    mocks.isSuperAdmin.mockResolvedValue(true)
    mocks.existingRoleIds = ['role-super']
    await expect(assignRolesToUser('acting', ['role-bar'])).resolves.toEqual({
      error: 'You cannot remove your own super admin role',
    })
    expect(mocks.assignRolesToUser).not.toHaveBeenCalled()
  })

  it('refuses removing the last super admin', async () => {
    mocks.isSuperAdmin.mockResolvedValue(true)
    mocks.existingRoleIds = ['role-super']
    mocks.superAdminCount = 1
    await expect(assignRolesToUser('target', [])).resolves.toEqual({ error: 'You cannot remove the last super admin' })
  })

  it('lets a super admin remove another super admin when others remain', async () => {
    mocks.isSuperAdmin.mockResolvedValue(true)
    mocks.existingRoleIds = ['role-super']
    await expect(assignRolesToUser('target', [])).resolves.toEqual({ success: true })
    expect(mocks.assignRolesToUser).toHaveBeenCalledWith('target', [], 'acting')
  })
})

describe('assignPermissionsToRole checks only what is added', () => {
  const permissions = [
    { id: 'p-events-view', module_name: 'events', action: 'view' },
    { id: 'p-settings-manage', module_name: 'settings', action: 'manage' },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getCurrentUser.mockResolvedValue({ user: { id: 'acting', email: 'a@example.com' }, error: null })
    mocks.checkUserPermission.mockResolvedValue(true)
    mocks.getAllPermissions.mockResolvedValue(permissions)
    mocks.assignPermissionsToRole.mockResolvedValue({ oldPermissions: [], newPermissions: [] })
  })

  it('keeps a permission the caller lacks when the role already has it', async () => {
    mocks.getRolePermissions.mockResolvedValue([{ permission_id: 'p-settings-manage' }])
    mocks.getPermissionStatus.mockResolvedValue('denied')
    await expect(assignPermissionsToRole('role-bar', ['p-settings-manage'])).resolves.toEqual({ success: true })
    expect(mocks.getPermissionStatus).not.toHaveBeenCalled()
  })

  it('refuses adding a permission the caller lacks', async () => {
    mocks.getRolePermissions.mockResolvedValue([])
    mocks.getPermissionStatus.mockResolvedValue('denied')
    await expect(assignPermissionsToRole('role-bar', ['p-settings-manage'])).resolves.toEqual({
      error: 'You cannot grant permissions that you do not already hold',
    })
    expect(mocks.assignPermissionsToRole).not.toHaveBeenCalled()
  })

  it('treats a super admin (allowed status) as holding everything', async () => {
    mocks.getRolePermissions.mockResolvedValue([])
    mocks.getPermissionStatus.mockResolvedValue('allowed')
    await expect(assignPermissionsToRole('role-bar', ['p-settings-manage', 'p-events-view'])).resolves.toEqual({
      success: true,
    })
    expect(mocks.getPermissionStatus).toHaveBeenCalledWith('settings', 'manage', 'acting')
  })
})
