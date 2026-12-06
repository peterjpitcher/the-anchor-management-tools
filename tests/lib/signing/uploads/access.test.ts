// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  isSuperAdmin: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`)
  }),
}))

vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: mocks.getCurrentUser }))
vi.mock('@/services/permission', () => ({ PermissionService: { isSuperAdmin: mocks.isSuperAdmin } }))
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { assertSigningUploadsAdminForPage, requireSigningUploadsAdmin } from '@/lib/signing/uploads/access'

const USER = { id: 'user-1', email: 'peter@example.com' }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCurrentUser.mockResolvedValue({ user: USER, error: null })
  mocks.isSuperAdmin.mockResolvedValue(true)
})

describe('requireSigningUploadsAdmin', () => {
  it('returns the signed-in super admin', async () => {
    await expect(requireSigningUploadsAdmin()).resolves.toEqual({ userId: 'user-1', email: 'peter@example.com' })
    expect(mocks.isSuperAdmin).toHaveBeenCalledWith('user-1')
  })

  it('refuses when nobody is signed in, without looking up a role', async () => {
    mocks.getCurrentUser.mockResolvedValue({ user: null, error: null })
    await expect(requireSigningUploadsAdmin()).rejects.toThrow('Unauthorized')
    expect(mocks.isSuperAdmin).not.toHaveBeenCalled()
  })

  it('refuses anyone who is not a super admin', async () => {
    mocks.isSuperAdmin.mockResolvedValue(false)
    await expect(requireSigningUploadsAdmin()).rejects.toThrow('Insufficient permissions')
  })

  it('refuses when the role lookup fails: an unverifiable role is not a permitted one', async () => {
    mocks.isSuperAdmin.mockRejectedValue(new Error('lookup failed'))
    await expect(requireSigningUploadsAdmin()).rejects.toThrow('Insufficient permissions')
  })

  it('refuses anything that is not exactly true', async () => {
    mocks.isSuperAdmin.mockResolvedValue('yes')
    await expect(requireSigningUploadsAdmin()).rejects.toThrow('Insufficient permissions')
  })
})

describe('assertSigningUploadsAdminForPage', () => {
  it('returns the admin for a super admin', async () => {
    await expect(assertSigningUploadsAdminForPage()).resolves.toMatchObject({ userId: 'user-1' })
    expect(mocks.redirect).not.toHaveBeenCalled()
  })

  it('sends everyone else to /unauthorized', async () => {
    mocks.isSuperAdmin.mockResolvedValue(false)
    await expect(assertSigningUploadsAdminForPage()).rejects.toThrow('NEXT_REDIRECT:/unauthorized')
    mocks.getCurrentUser.mockResolvedValue({ user: null, error: null })
    await expect(assertSigningUploadsAdminForPage()).rejects.toThrow('NEXT_REDIRECT:/unauthorized')
    mocks.isSuperAdmin.mockRejectedValue(new Error('boom'))
    mocks.getCurrentUser.mockResolvedValue({ user: USER, error: null })
    await expect(assertSigningUploadsAdminForPage()).rejects.toThrow('NEXT_REDIRECT:/unauthorized')
  })
})
