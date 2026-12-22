import { beforeEach, describe, expect, it, vi } from 'vitest'

const getUser = vi.hoisted(() => vi.fn())
const inFilter = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser } }) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: (columns: string) => ({ in: (column: string, values: string[]) => inFilter(table, columns, column, values) }),
    }),
  }),
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { findExistingBusinessContactEmails } from '@/app/actions/marketing-contact-dedupe'

describe('findExistingBusinessContactEmails', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'staff@example.test' } } })
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    // The table stores addresses trimmed and lower-cased, so it echoes back the ones it holds.
    inFilter.mockImplementation(async (_table: string, _columns: string, _column: string, values: string[]) => ({
      data: values.filter((email) => email.endsWith('@known.test')).map((email) => ({ email })),
      error: null,
    }))
  })

  it('normalises and de-duplicates the addresses, then returns the ones already on the list', async () => {
    const result = await findExistingBusinessContactEmails([' Jo@Known.test ', 'jo@known.test', 'new@else.test', ''])

    expect(result).toEqual({ success: true, data: ['jo@known.test'] })
    expect(checkUserPermission).toHaveBeenCalledWith('marketing', 'create', 'user-1')
    expect(inFilter).toHaveBeenCalledTimes(1)
    expect(inFilter).toHaveBeenCalledWith('business_contacts', 'email', 'email', ['jo@known.test', 'new@else.test'])
  })

  it('checks a large file in chunks, past the old 5,000 contact ceiling of the browser loop', async () => {
    const emails = Array.from({ length: 450 }, (_, index) => `person${index}@known.test`)
    const result = await findExistingBusinessContactEmails(emails)

    expect(inFilter).toHaveBeenCalledTimes(3)
    expect(inFilter.mock.calls.map((call) => (call[3] as string[]).length)).toEqual([200, 200, 50])
    expect(result.data).toHaveLength(450)
  })

  it('refuses without marketing create, the permission the import needs, and reads nothing', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(false)
    expect(await findExistingBusinessContactEmails(['a@known.test'])).toEqual({ error: 'Insufficient permissions' })
    expect(inFilter).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect(await findExistingBusinessContactEmails(['a@known.test'])).toEqual({ error: 'Unauthorized' })
  })

  it('reports a failed read instead of saying nothing exists', async () => {
    inFilter.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await findExistingBusinessContactEmails(['a@known.test'])).toEqual({
      error: 'Could not check which contacts already exist',
    })
  })

  it('rejects more addresses than one import can hold', async () => {
    const result = await findExistingBusinessContactEmails(Array.from({ length: 5001 }, (_, index) => `${index}@x.test`))
    expect(result.error).toMatch(/At most 5000/)
    expect(inFilter).not.toHaveBeenCalled()
  })
})
