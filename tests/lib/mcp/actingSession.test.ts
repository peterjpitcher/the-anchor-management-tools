import { beforeEach, describe, expect, it, vi } from 'vitest'

// The admin API and the anon client are stood in for. Every id and address here is made up.
const admin = vi.hoisted(() => ({
  getUserById: vi.fn(),
  generateLink: vi.fn(),
}))
const anon = vi.hoisted(() => ({
  verifyOtp: vi.fn(),
  setSession: vi.fn(),
  refreshSession: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ auth: { admin } }),
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ auth: anon }),
}))

const USER = '11111111-1111-4111-8111-111111111111'
const session = { access_token: 'access', refresh_token: 'refresh', expires_in: 3600, user: { id: USER } }

beforeEach(() => {
  vi.resetModules()
  vi.useRealTimers()
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://fixture.supabase.invalid'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'fixture-anon-key'
  admin.getUserById.mockReset().mockResolvedValue({ data: { user: { email: 'fixture@example.invalid' } }, error: null })
  admin.generateLink.mockReset().mockResolvedValue({ data: { properties: { hashed_token: 'hash' } }, error: null })
  anon.verifyOtp.mockReset()
  anon.setSession.mockReset().mockResolvedValue({ error: null })
  anon.refreshSession.mockReset()
})

describe('the acting session', () => {
  it('should make a new link and try again when another instance has cancelled the first', async () => {
    anon.verifyOtp
      .mockResolvedValueOnce({ data: { session: null }, error: { message: 'Email link is invalid or has expired' } })
      .mockResolvedValueOnce({ data: { session }, error: null })
    const { createActingClient } = await import('@/lib/mcp/acting-session')

    await expect(createActingClient(USER)).resolves.toBeTruthy()

    expect(admin.generateLink).toHaveBeenCalledTimes(2)
  })

  it('should give up after three refused links', async () => {
    anon.verifyOtp.mockResolvedValue({ data: { session: null }, error: { message: 'Email link is invalid or has expired' } })
    const { createActingClient } = await import('@/lib/mcp/acting-session')

    await expect(createActingClient(USER)).rejects.toThrow('could not be verified')

    expect(admin.generateLink).toHaveBeenCalledTimes(3)
  })

  it('should not try again when the account cannot be loaded', async () => {
    admin.getUserById.mockResolvedValue({ data: { user: null }, error: { message: 'not found' } })
    const { createActingClient } = await import('@/lib/mcp/acting-session')

    await expect(createActingClient(USER)).rejects.toThrow('could not be loaded')

    expect(admin.getUserById).toHaveBeenCalledTimes(1)
  })
})
