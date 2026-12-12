// @vitest-environment node
// Who signs for the business when the app sends a staff document by itself. Found at run time by
// sign-in email, never by a stored id; not found or ambiguous means null, never a guess.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))

import { getCompanySignatory, getDpsSignatory } from '@/lib/signing/company-signatory'

function seed(profiles: Array<Record<string, unknown>>, employees: Array<Record<string, unknown>> = []): ReturnType<typeof createFakeDb> {
  const db = createFakeDb({ profiles, employees })
  mocks.client = db.client
  return db
}

beforeEach(() => vi.clearAllMocks())

describe('company signatories', () => {
  it('finds Peter by his email and reads his name and job title from his employee record', async () => {
    seed(
      [{ id: 'user-peter', email: 'Peter@OrangeJelly.co.uk' }, { id: 'user-other', email: 'other@example.com' }],
      [{ employee_id: 'e1', auth_user_id: 'user-peter', first_name: 'Peter', last_name: 'Pitcher', job_title: 'Owner' }]
    )
    expect(await getCompanySignatory()).toEqual({ id: 'user-peter', email: 'peter@orangejelly.co.uk', name: 'Peter Pitcher', position: 'Owner' })
  })

  it('finds Billy, the DPS', async () => {
    seed(
      [{ id: 'user-billy', email: 'billy@orangejelly.co.uk' }],
      [{ employee_id: 'e2', auth_user_id: 'user-billy', first_name: 'Billy', last_name: 'Summers', job_title: 'General Manager' }]
    )
    expect(await getDpsSignatory()).toMatchObject({ id: 'user-billy', name: 'Billy Summers' })
  })

  it('falls back to the known name when there is no employee record, but still needs the login', async () => {
    seed([{ id: 'user-peter', email: 'peter@orangejelly.co.uk' }])
    expect(await getCompanySignatory()).toEqual({ id: 'user-peter', email: 'peter@orangejelly.co.uk', name: 'Peter Pitcher', position: null })
  })

  it('is null when nobody has that login, so the caller skips the document and tells the manager', async () => {
    seed([{ id: 'user-other', email: 'other@example.com' }])
    expect(await getCompanySignatory()).toBeNull()
    expect(await getDpsSignatory()).toBeNull()
  })

  it('is null when two logins share the address, rather than picking one', async () => {
    seed([{ id: 'a', email: 'peter@orangejelly.co.uk' }, { id: 'b', email: 'peter@orangejelly.co.uk' }])
    expect(await getCompanySignatory()).toBeNull()
  })

  it('throws when the lookup itself fails, so a failed read is never read as "nobody"', async () => {
    const db = seed([{ id: 'user-peter', email: 'peter@orangejelly.co.uk' }])
    db.failNext({ table: 'profiles', operation: 'select', message: 'permission denied' })
    await expect(getCompanySignatory()).rejects.toThrow('Could not look up the signatory')
  })
})
