// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getCurrentUser: vi.fn(), listMenusWithCategories: vi.fn() }))

vi.mock('@/lib/supabase/current-user', () => ({ getCurrentUser: mocks.getCurrentUser }))
vi.mock('@/app/actions/menu-management', () => ({ listMenusWithCategories: mocks.listMenusWithCategories }))

import { GET } from '@/app/api/menu-management/menus/route'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCurrentUser.mockResolvedValue({ user: { id: 'user-1' } })
})

describe('GET /api/menu-management/menus', () => {
  it('answers 401 when nobody is signed in, without reading menus', async () => {
    mocks.getCurrentUser.mockResolvedValue({ user: null })
    const response = await GET()
    expect(response.status).toBe(401)
    expect(mocks.listMenusWithCategories).not.toHaveBeenCalled()
  })

  it('answers 403 when the user may not view menus', async () => {
    mocks.listMenusWithCategories.mockResolvedValue({ error: 'You do not have permission to view menus' })
    expect((await GET()).status).toBe(403)
  })

  it('answers 500 for an unexpected failure', async () => {
    mocks.listMenusWithCategories.mockResolvedValue({ error: 'connection reset' })
    expect((await GET()).status).toBe(500)
  })

  it('answers 200 with the menus', async () => {
    mocks.listMenusWithCategories.mockResolvedValue({ data: [{ code: 'main' }] })
    const response = await GET()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: [{ code: 'main' }] })
  })
})
