import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/auth', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/auth')>('@/lib/api/auth')
  return {
    ...actual,
    withApiAuth: vi.fn(
      async (handler: (request: Request, apiKey: unknown) => Promise<Response>, _p: string[], request?: Request) =>
        handler(request || new Request('http://localhost/api/menu/specials'), { id: 'test-key' }),
    ),
  }
})

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { createAdminClient } from '@/lib/supabase/admin'
import { GET } from '@/app/api/menu/specials/route'

function adminReturning(rows: Array<Record<string, unknown>>) {
  const builder: any = {
    select: () => builder,
    eq: () => builder,
    order: async () => ({ data: rows, error: null }),
  }
  return { from: () => builder }
}

function special(id: string, from: string | null, until: string | null) {
  return { dish_id: id, name: id, available_from: from, available_until: until, selling_price: 10, gp_pct: 0.5 }
}

describe('GET /api/menu/specials date window', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps a special on its last day in London, late in the evening', async () => {
    // 23:30 BST on 15 June 2026 is 22:30 UTC: still the 15th in London.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-15T22:30:00Z'))
    vi.mocked(createAdminClient).mockReturnValue(
      adminReturning([
        special('ends-today', '2026-06-01', '2026-06-15'),
        special('ended-yesterday', '2026-06-01', '2026-06-14'),
        special('starts-today', '2026-06-15', null),
        special('starts-tomorrow', '2026-06-16', null),
      ]) as never,
    )

    const response = await GET(new Request('http://localhost/api/menu/specials') as never)
    const body = await response.json()
    const ids = (body.data?.specials ?? body.specials).map((s: { id: string }) => s.id)

    expect(ids).toContain('ends-today')
    expect(ids).toContain('starts-today')
    expect(ids).not.toContain('ended-yesterday')
    expect(ids).not.toContain('starts-tomorrow')
  })

  it('shows a special starting today in the early hours of a London morning', async () => {
    // 00:30 BST on 16 June is 23:30 UTC on the 15th: already the 16th in London.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-15T23:30:00Z'))
    vi.mocked(createAdminClient).mockReturnValue(adminReturning([special('starts-16th', '2026-06-16', null)]) as never)

    const response = await GET(new Request('http://localhost/api/menu/specials') as never)
    const body = await response.json()
    const ids = (body.data?.specials ?? body.specials).map((s: { id: string }) => s.id)

    expect(ids).toEqual(['starts-16th'])
  })
})
