// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  checkUserPermission: vi.fn(),
  isSuperAdmin: vi.fn(),
  getCurrentUser: vi.fn(),
}))

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: mocks.checkUserPermission }))
vi.mock('@/services/permission', () => ({ PermissionService: { isSuperAdmin: mocks.isSuperAdmin } }))
vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: mocks.getCurrentUser }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))

import { canSendSigningKind, canViewSigningKind, viewableSigningKinds } from '@/lib/signing/staff'
import { SIGNING_KIND_DEFINITIONS } from '@/lib/signing/kinds'
import { SIGNING_KINDS } from '@/lib/signing/types'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.checkUserPermission.mockResolvedValue(true)
  mocks.isSuperAdmin.mockResolvedValue(true)
  mocks.getCurrentUser.mockResolvedValue({ user: { id: 'me' }, error: null })
})

describe('the uploaded document kind is super admin only', () => {
  it('is the only kind with the lock, and holds roles:manage as a second lock', () => {
    const locked = SIGNING_KINDS.filter((kind) => SIGNING_KIND_DEFINITIONS[kind].superAdminOnly)
    expect(locked).toEqual(['uploaded_document'])
    expect(SIGNING_KIND_DEFINITIONS.uploaded_document.sendPermission).toEqual({ module: 'roles', action: 'manage' })
    expect(SIGNING_KIND_DEFINITIONS.uploaded_document.viewPermission).toEqual({ module: 'roles', action: 'manage' })
  })

  it('lets a super admin who holds the permission send and view', async () => {
    await expect(canSendSigningKind('uploaded_document', 'u1')).resolves.toBe(true)
    await expect(canViewSigningKind('uploaded_document', 'u1')).resolves.toBe(true)
    expect(mocks.isSuperAdmin).toHaveBeenCalledWith('u1')
  })

  it('refuses a user who holds roles:manage but is not a super admin', async () => {
    mocks.isSuperAdmin.mockResolvedValue(false)
    await expect(canSendSigningKind('uploaded_document', 'u1')).resolves.toBe(false)
    await expect(canViewSigningKind('uploaded_document', 'u1')).resolves.toBe(false)
  })

  it('refuses a super admin when the second lock fails', async () => {
    mocks.checkUserPermission.mockResolvedValue(false)
    await expect(canSendSigningKind('uploaded_document', 'u1')).resolves.toBe(false)
  })

  it('refuses when the role lookup fails, and when nobody is signed in', async () => {
    mocks.isSuperAdmin.mockRejectedValue(new Error('down'))
    await expect(canViewSigningKind('uploaded_document', 'u1')).resolves.toBe(false)
    mocks.isSuperAdmin.mockResolvedValue(true)
    mocks.getCurrentUser.mockResolvedValue({ user: null, error: null })
    await expect(canViewSigningKind('uploaded_document')).resolves.toBe(false)
  })

  it('reads the signed-in user when no id is given', async () => {
    await expect(canSendSigningKind('uploaded_document')).resolves.toBe(true)
    expect(mocks.isSuperAdmin).toHaveBeenCalledWith('me')
  })

  it('does not ask about super admins for any other kind', async () => {
    await expect(canSendSigningKind('client_agreement', 'u1')).resolves.toBe(true)
    await expect(canViewSigningKind('employment_agreement', 'u1')).resolves.toBe(true)
    expect(mocks.isSuperAdmin).not.toHaveBeenCalled()
  })

  it('drops the kind from a list of viewable kinds unless the user is a super admin', async () => {
    const kinds = ['client_agreement', 'uploaded_document', 'job_offer'] as const
    await expect(viewableSigningKinds([...kinds], 'u1')).resolves.toEqual([...kinds])
    mocks.isSuperAdmin.mockResolvedValue(false)
    await expect(viewableSigningKinds([...kinds], 'u1')).resolves.toEqual(['client_agreement', 'job_offer'])
    mocks.isSuperAdmin.mockRejectedValue(new Error('down'))
    await expect(viewableSigningKinds([...kinds], 'u1')).resolves.toEqual(['client_agreement', 'job_offer'])
  })

  it('does not look up the role when no listed kind needs it', async () => {
    await viewableSigningKinds(['client_agreement'], 'u1')
    expect(mocks.isSuperAdmin).not.toHaveBeenCalled()
  })
})
