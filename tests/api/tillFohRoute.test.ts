import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { getMcpActingContext } from '@/lib/mcp/acting-context'

/**
 * The till's way into the FOH routes: the real key guard and wrapper, with the database behind
 * the key lookup and the acting session replaced. The till key must hold `till:foh` by name, and
 * the handler runs as the shared FOH login named by TILL_FOH_USER_ID, marked as the till.
 */

type KeyRow = { id: string; name: string; permissions: string[]; rate_limit: number; is_active: boolean; expires_at: string | null }

const state = vi.hoisted(() => ({
  keyRows: [] as KeyRow[],
  usage: [] as Array<{ endpoint: string; status_code: number }>,
}))

vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ getAll: () => [], set: () => undefined }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'api_keys') {
        const lookup: Record<string, unknown> = {}
        lookup.select = () => lookup
        lookup.eq = () => lookup
        lookup.then = (resolve: (value: unknown) => unknown) => resolve({ data: state.keyRows, error: null })
        const touch: Record<string, unknown> = {}
        touch.eq = () => touch
        touch.select = () => touch
        touch.maybeSingle = async () => ({ data: { id: 'key-1' }, error: null })
        return { select: () => lookup, update: () => touch }
      }
      if (table === 'api_usage') {
        const count: Record<string, unknown> = {}
        count.eq = () => count
        count.gte = () => count
        count.then = (resolve: (value: unknown) => unknown) => resolve({ count: 0, error: null })
        return {
          select: () => count,
          insert: async (row: { endpoint: string; status_code: number }) => {
            state.usage.push(row)
            return { error: null }
          },
        }
      }
      throw new Error(`Unexpected table in test: ${table}`)
    },
  }),
}))
vi.mock('@/lib/mcp/acting-session', () => ({
  createActingClient: vi.fn(async (userId: string) => ({ actingAs: userId })),
}))

const FOH_LOGIN = '11111111-2222-4333-8444-555555555555'
const TILL_KEY: KeyRow = { id: 'key-1', name: 'Till', permissions: ['till:foh'], rate_limit: 2000, is_active: true, expires_at: null }

const request = (path = '/api/till/foh/bookings/0d4e8a52-9c43-4b8e-a1f0-2a6f7f0c1d11/seated') =>
  new NextRequest(`https://management.example.com${path}`, {
    method: 'POST',
    headers: { 'x-api-key': 'secret-key' },
  })

async function wrapped() {
  const { tillFoh } = await import('@/lib/till/foh-route')
  const seen: Array<{ userId?: string; keyName?: string; channel?: string; client?: unknown }> = []
  const handler = tillFoh(async () => {
    const acting = getMcpActingContext()
    seen.push({ userId: acting?.userId, keyName: acting?.keyName, channel: acting?.channel, client: await acting?.getClient() })
    return Response.json({ success: true })
  })
  return { handler, seen }
}

beforeEach(() => {
  state.keyRows = [TILL_KEY]
  state.usage = []
  vi.stubEnv('TILL_FOH_USER_ID', FOH_LOGIN)
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('tillFoh', () => {
  it('runs the FOH handler as the shared FOH login, marked as the till', async () => {
    const { handler, seen } = await wrapped()

    const response = await handler(request(), {})

    expect(response.status).toBe(200)
    expect(seen).toEqual([{ userId: FOH_LOGIN, keyName: 'Till', channel: 'till', client: { actingAs: FOH_LOGIN } }])
    expect(getMcpActingContext()).toBeUndefined()
    expect(state.usage.at(-1)).toMatchObject({ endpoint: '/api/till/foh/bookings/{id}/seated', status_code: 200 })
  })

  it('refuses a request with no key', async () => {
    state.keyRows = []
    const { handler, seen } = await wrapped()

    const response = await handler(request(), {})

    expect(response.status).toBe(401)
    expect(seen).toEqual([])
  })

  it.each([
    ['another scope', ['read:events']],
    ['the wildcard', ['*']],
    ['agent access', ['mcp:full']],
  ])('refuses a key holding %s but not till:foh by name', async (_name, permissions) => {
    state.keyRows = [{ ...TILL_KEY, permissions }]
    const { handler, seen } = await wrapped()

    const response = await handler(request(), {})

    expect(response.status).toBe(403)
    expect(seen).toEqual([])
  })

  it.each([['unset', ''], ['not an id', 'owner']])('answers 503 and acts as nobody when the FOH login is %s', async (_name, value) => {
    vi.stubEnv('TILL_FOH_USER_ID', value)
    const { handler, seen } = await wrapped()

    const response = await handler(request(), {})

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'TILL_NOT_CONFIGURED' } })
    expect(seen).toEqual([])
  })

  it('has a till route for every FOH route', async () => {
    const { readdirSync, statSync } = await import('node:fs')
    const { join, relative } = await import('node:path')
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) return files(path)
        return name === 'route.ts' ? [path] : []
      })
    const routes = (root: string) => files(root).map((path) => relative(root, path))
    const foh = routes('src/app/api/foh')
    const till = new Set(routes('src/app/api/till/foh'))

    expect(foh.filter((path) => !till.has(path))).toEqual([])
  })
})
