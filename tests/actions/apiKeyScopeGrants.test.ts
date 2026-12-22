import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), unstable_cache: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/services/permission', () => ({ PermissionService: { isSuperAdmin: vi.fn() } }))
vi.mock('@/lib/api/auth', () => ({
  generateApiKey: vi.fn().mockResolvedValue('plain-key'),
  hashApiKey: vi.fn().mockResolvedValue('hashed-key'),
}))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { PermissionService } from '@/services/permission'
import { generateApiKey, getApiKeys, updateApiKey } from '@/app/(authenticated)/settings/api-keys/actions'
import { isSuperAdminOnlyScope } from '@/lib/api/scopes'

const mockedCreateClient = createClient as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedIsSuperAdmin = PermissionService.isSuperAdmin as unknown as Mock

const KEY_ID = '11111111-1111-4111-8111-111111111111'

function setUp(existing?: Record<string, unknown>) {
  mockedCreateClient.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'a@example.com' } } }) },
  })
  const insertSingle = vi.fn().mockResolvedValue({
    data: { id: KEY_ID, name: 'Key', permissions: ['read:events'], rate_limit: 1000, is_active: true },
    error: null,
  })
  const insertSelect = vi.fn().mockReturnValue({ single: insertSingle })
  const insert = vi.fn().mockReturnValue({ select: insertSelect })
  const updateEq = vi.fn().mockResolvedValue({ error: null })
  const update = vi.fn().mockReturnValue({ eq: updateEq })
  const order = vi.fn().mockResolvedValue({ data: [], error: null })
  const select = vi.fn().mockReturnValue({
    order,
    eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: existing ?? null, error: null }) }),
  })
  mockedCreateAdminClient.mockReturnValue({
    rpc: vi.fn().mockResolvedValue({ data: true, error: null }),
    from: vi.fn(() => ({ insert, update, select })),
  })
  return { insert, update, select }
}

const base = { name: 'Key', description: '', rate_limit: 1000 }

describe('API key scope grants', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('classes the agent, takings and till scopes as super admin only', () => {
    for (const scope of ['mcp:full', 'read:takings', 'till:foh', 'read:till_staff', 'write:till_cashup']) {
      expect(isSuperAdminOnlyScope(scope)).toBe(true)
    }
    for (const scope of ['read:events', 'create:bookings', '*', 'write:ops_alerts']) {
      expect(isSuperAdminOnlyScope(scope)).toBe(false)
    }
  })

  it('refuses an unknown scope', async () => {
    const { insert } = setUp()
    const result = await generateApiKey({ ...base, permissions: ['read:everything'] })
    expect(result).toEqual({ error: 'Unknown permission' })
    expect(insert).not.toHaveBeenCalled()
  })

  it('refuses mcp:full from a settings manager who is not a super admin', async () => {
    mockedIsSuperAdmin.mockResolvedValue(false)
    const { insert } = setUp()
    const result = await generateApiKey({ ...base, permissions: ['read:events', 'mcp:full'] })
    expect(result).toEqual({ error: 'Only a super admin can grant: mcp:full' })
    expect(insert).not.toHaveBeenCalled()
  })

  it('refuses when the super admin lookup fails', async () => {
    mockedIsSuperAdmin.mockRejectedValue(new Error('down'))
    const { insert } = setUp()
    const result = await generateApiKey({ ...base, permissions: ['till:foh'] })
    expect(result).toEqual({ error: 'Failed to verify permissions' })
    expect(insert).not.toHaveBeenCalled()
  })

  it('lets a super admin grant a till scope, clamps the rate limit and never selects the hash', async () => {
    mockedIsSuperAdmin.mockResolvedValue(true)
    const { insert } = setUp()
    const result = await generateApiKey({ ...base, permissions: ['till:foh'], rate_limit: 10_000_000 })
    expect(result).toMatchObject({ plainKey: 'plain-key' })
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ permissions: ['till:foh'], rate_limit: 100_000 }))
    const selectArg = insert.mock.results[0].value.select.mock.calls[0][0] as string
    expect(selectArg).not.toContain('key_hash')
    expect(selectArg).not.toBe('*')
  })

  it('lets a manager keep a powerful scope the key already holds, but not add one', async () => {
    mockedIsSuperAdmin.mockResolvedValue(false)
    const { update } = setUp({ id: KEY_ID, permissions: ['till:foh'], name: 'Till', rate_limit: 1000 })

    const kept = await updateApiKey({ id: KEY_ID, ...base, permissions: ['till:foh'] })
    expect(kept).toEqual({ success: true })
    expect(mockedIsSuperAdmin).not.toHaveBeenCalled()

    update.mockClear()
    const added = await updateApiKey({ id: KEY_ID, ...base, permissions: ['till:foh', 'mcp:full'] })
    expect(added).toEqual({ error: 'Only a super admin can grant: mcp:full' })
    expect(update).not.toHaveBeenCalled()
  })

  it('lists keys with explicit columns, never key_hash', async () => {
    const { select } = setUp()
    await getApiKeys()
    const columns = select.mock.calls[0][0] as string
    expect(columns).not.toContain('key_hash')
    expect(columns).toContain('permissions')
  })
})
