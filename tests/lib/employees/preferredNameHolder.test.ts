import { describe, expect, it, vi } from 'vitest'
import { findPreferredNameHolder } from '@/lib/employees/preferred-name-holder'
import type { createAdminClient } from '@/lib/supabase/admin'

type AdminClient = ReturnType<typeof createAdminClient>

function clientReturning(result: { data: unknown; error: unknown }) {
  const chain = {
    select: vi.fn(() => chain),
    in: vi.fn(() => chain),
    not: vi.fn(() => Promise.resolve(result)),
  }
  return { client: { from: vi.fn(() => chain) } as unknown as AdminClient, chain }
}

const ROWS = [
  { employee_id: 'a', first_name: 'Jacob', last_name: 'Hill', preferred_name: 'Jacob H' },
  { employee_id: 'b', first_name: 'Jacob', last_name: 'West', preferred_name: ' jacob h ' },
  { employee_id: 'c', first_name: 'Sam', last_name: 'Lee', preferred_name: 'S_m' },
]

describe('findPreferredNameHolder', () => {
  it('matches on the normalised key and copes with more than one holder', async () => {
    const { client } = clientReturning({ data: ROWS, error: null })
    const result = await findPreferredNameHolder(client, 'JACOB H')
    expect(result).toEqual({ ok: true, holder: { employeeId: 'a', legalName: 'Jacob Hill' } })
  })

  it('does not treat _ or % as wildcards', async () => {
    const { client } = clientReturning({ data: ROWS, error: null })
    expect(await findPreferredNameHolder(client, 'Sam')).toEqual({ ok: true, holder: null })
    expect(await findPreferredNameHolder(client, '%')).toEqual({ ok: true, holder: null })
  })

  it('leaves out the employee being edited', async () => {
    const { client } = clientReturning({ data: [ROWS[2]], error: null })
    expect(await findPreferredNameHolder(client, 's_m', 'c')).toEqual({ ok: true, holder: null })
  })

  it('reports a failed look-up rather than saying the name is free', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = clientReturning({ data: null, error: { message: 'down' } })
    expect(await findPreferredNameHolder(client, 'Jacob H')).toEqual({ ok: false })
    consoleError.mockRestore()
  })

  it('skips the look-up for a blank name', async () => {
    const { client } = clientReturning({ data: ROWS, error: null })
    expect(await findPreferredNameHolder(client, '   ')).toEqual({ ok: true, holder: null })
    expect(client.from).not.toHaveBeenCalled()
  })
})
