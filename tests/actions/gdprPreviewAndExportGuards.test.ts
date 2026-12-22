import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/services/customer-erasure', () => ({ eraseCustomers: vi.fn() }))
vi.mock('@/services/gdpr', () => ({
  GdprService: { resolveErasureSubject: vi.fn(), exportSubjectData: vi.fn(), exportUserData: vi.fn() },
}))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { GdprService } from '@/services/gdpr'
import { eraseCustomers } from '@/services/customer-erasure'
import { exportUserData, previewGuestErasure } from '@/app/actions/gdpr'

const mockedCreateClient = createClient as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock

function signedIn(user: { id: string } | null, roles: string[] = []) {
  mockedCreateClient.mockResolvedValue({ auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) } })
  mockedCreateAdminClient.mockReturnValue({
    rpc: vi.fn().mockResolvedValue({ data: roles.map((role_name) => ({ role_name })), error: null }),
  })
}

describe('GDPR guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('refuses exportUserData with a userId when nobody is signed in', async () => {
    signedIn(null)
    await expect(exportUserData('someone-else')).resolves.toEqual({ error: 'User not authenticated' })
    expect(GdprService.exportUserData).not.toHaveBeenCalled()
  })

  it('refuses the erasure preview for a non super admin', async () => {
    signedIn({ id: 'manager-1' }, ['manager'])
    await expect(previewGuestErasure('guest@example.com')).resolves.toEqual({ error: 'Insufficient permissions' })
    expect(GdprService.resolveErasureSubject).not.toHaveBeenCalled()
  })

  it('shows who and how much an erasure reaches without erasing anything', async () => {
    signedIn({ id: 'admin-1' }, ['super_admin'])
    ;(GdprService.resolveErasureSubject as Mock).mockResolvedValue({
      profileId: null, profileEmail: null, customerIds: ['c-1'], emails: ['guest@example.com'], phones: [],
    })
    ;(GdprService.exportSubjectData as Mock).mockResolvedValue({
      data: JSON.stringify({ customers: [{ id: 'c-1', first_name: 'Jo', last_name: 'Bloggs', email: 'guest@example.com' }] }),
      counts: { customers: 1, tableBookings: 3 },
    })

    const result = await previewGuestErasure('guest@example.com')

    expect(result).toEqual({
      success: true,
      preview: { customers: [{ id: 'c-1', name: 'Jo Bloggs' }], hasStaffProfile: false, counts: { customers: 1, tableBookings: 3 } },
    })
    expect(eraseCustomers).not.toHaveBeenCalled()
  })
})
