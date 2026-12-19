// @vitest-environment node
// The nav counts endpoint is polled by every open tab, so it makes one session check per poll:
// the counts loader's own, which answers null when nobody is signed in.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ load: vi.fn(), createClient: vi.fn() }))

vi.mock('@/actions/get-outstanding-counts', () => ({ getOutstandingCountsForSignedInUser: mocks.load }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))

import { GET } from '@/app/api/outstanding-counts/route'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/outstanding-counts', () => {
  it('answers 401 when the loader finds nobody signed in', async () => {
    mocks.load.mockResolvedValue(null)
    const response = await GET()
    expect(response.status).toBe(401)
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('returns the counts with no session check of its own', async () => {
    mocks.load.mockResolvedValue({ receipts: 2 })
    const response = await GET()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, data: { receipts: 2 } })
    expect(mocks.load).toHaveBeenCalledTimes(1)
    expect(mocks.createClient).not.toHaveBeenCalled()
  })
})
