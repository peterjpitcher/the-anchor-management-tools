// @vitest-environment node
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock('next/headers', () => ({ headers: mocks.headers, cookies: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    rpc: vi.fn().mockResolvedValue({ data: [{ role_name: 'super_admin' }], error: null }),
  })),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { PermissionService } from '@/services/permission'
import { proxy } from '@/proxy'
import { createSpecialHours } from '@/app/actions/business-hours'
import { handoverRequestRefusal, stoppedJobModule } from '@/lib/handover/requestGate'
import { assertWritable, permissionIsReadOnly, readOnlyRefusal } from '@/lib/handover/readOnly'
import { handoverHref, handoverShell, readOnlyBanner } from '@/lib/handover/shell'
import { apiWriteModule, CRON_MODULES, HANDOVER_MODULES, WAVES } from '@/lib/handover/modules'

const EVERYTHING = HANDOVER_MODULES.join(',')

const action = { 'next-action': 'abc' }

beforeEach(() => {
  mocks.headers.mockResolvedValue(new Headers(action))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.mocked(createAdminClient).mockClear()
})

describe('with the switches off', () => {
  it('refuses nothing', async () => {
    for (const module of HANDOVER_MODULES) {
      expect(readOnlyRefusal(module)).toBeNull()
      expect(() => assertWritable(module)).not.toThrow()
    }
    expect(permissionIsReadOnly('receipts', 'manage')).toBe(false)
    expect(handoverRequestRefusal('POST', '/api/table-bookings')).toBeNull()
    for (const job of Object.keys(CRON_MODULES)) expect(stoppedJobModule(`/api/cron/${job}`)).toBeNull()
    expect(stoppedJobModule('/api/jobs/process')).toBeNull()
    await expect(PermissionService.getPermissionStatus('receipts', 'manage', 'user-off')).resolves.toBe('allowed')
  })

  it('changes no link and shows no banner', () => {
    const shell = handoverShell()
    expect(shell).toEqual({ newAppUrl: null, readOnly: [], linked: [] })
    expect(handoverHref('/invoices', shell)).toBe('/invoices')
    expect(readOnlyBanner('/invoices', shell)).toBeNull()
  })
})

describe('with a module switched', () => {
  beforeEach(() => {
    vi.stubEnv('HANDOVER_READ_ONLY', 'receipts,hours')
    vi.stubEnv('HANDOVER_NEW_APP_URL', 'https://new.example.com/')
  })

  it('denies a changing permission in a server action, super admins included, without a lookup', async () => {
    await expect(PermissionService.getPermissionStatus('receipts', 'manage', 'user-1')).resolves.toBe('denied')
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('still allows reading, rendering a screen and other modules', async () => {
    await expect(PermissionService.getPermissionStatus('receipts', 'view', 'user-1')).resolves.toBe('allowed')
    await expect(PermissionService.getPermissionStatus('invoices', 'edit', 'user-1')).resolves.toBe('allowed')
    mocks.headers.mockResolvedValue(new Headers({ accept: 'text/html' }))
    await expect(PermissionService.getPermissionStatus('receipts', 'manage', 'user-1')).resolves.toBe('allowed')
  })

  it('treats a form posted without JavaScript as a change', async () => {
    mocks.headers.mockResolvedValue(new Headers({ accept: 'text/html', 'content-type': 'multipart/form-data; boundary=x' }))
    await expect(PermissionService.getPermissionStatus('receipts', 'manage', 'user-1')).resolves.toBe('denied')
  })

  it('treats a call with no request as a change', async () => {
    mocks.headers.mockRejectedValue(new Error('outside a request'))
    await expect(PermissionService.getPermissionStatus('receipts', 'manage', 'user-1')).resolves.toBe('denied')
  })

  it('answers an action with a plain message before anything is read or written', async () => {
    await expect(createSpecialHours(new FormData())).resolves.toEqual({
      error: 'Opening hours can no longer be changed here. Use the new app at https://new.example.com.',
    })
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('links and banners the moved screens only', () => {
    vi.stubEnv('HANDOVER_LINKS', 'receipts')
    const shell = handoverShell()
    expect(handoverHref('/receipts', shell)).toBe('https://new.example.com/receipts')
    expect(handoverHref('/invoices', shell)).toBe('/invoices')
    expect(readOnlyBanner('/receipts/rules', shell)).toEqual({
      label: 'Receipts and expenses', href: 'https://new.example.com/receipts/rules',
    })
    expect(readOnlyBanner('/invoices', shell)).toBeNull()
  })

  it('knows the wave names and ignores a wrong one', () => {
    vi.stubEnv('HANDOVER_READ_ONLY', 'wave1,nonsense')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const module of WAVES.wave1) expect(readOnlyRefusal(module)).not.toBeNull()
    expect(readOnlyRefusal('events')).toBeNull()
    error.mockRestore()
  })
})

function routesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return routesUnder(path)
    return entry.name === 'route.ts' ? [path] : []
  })
}

/** API folders whose writes are allowed however the switches are set. */
const ALWAYS_OPEN = [
  '/api/bug-report', '/api/client-errors', '/api/cron', '/api/customers/lookup', '/api/external/event-bookings/rebook',
  '/api/handover', '/api/mcp', '/api/stripe', '/api/table-bookings/leads/opt-out', '/api/till/foh/vouchers/find',
  '/api/unsubscribe', '/api/webhooks', '/api/website',
]

describe('requests', () => {
  beforeEach(() => vi.stubEnv('HANDOVER_READ_ONLY', EVERYTHING))

  it('refuses every API write that is not on the always open list', () => {
    const unplaced = routesUnder('src/app/api')
      .filter((file) => /export (async function|const) (POST|PUT|PATCH|DELETE)\b/.test(readFileSync(file, 'utf8')))
      .map((file) => file.replace('src/app', '').replace('/route.ts', ''))
      .filter((path) => !handoverRequestRefusal('POST', path))
      .filter((path) => !ALWAYS_OPEN.some((open) => path === open || path.startsWith(`${open}/`)))
    expect(unplaced).toEqual([])
  })

  it('keeps opt-outs, webhooks and reads open', () => {
    for (const path of ['/api/unsubscribe', '/api/webhooks/twilio', '/api/stripe/webhook', '/api/handover/consent-events']) {
      expect(handoverRequestRefusal('POST', path)).toBeNull()
    }
    expect(apiWriteModule('/api/table-bookings/leads/opt-out')).toBeNull()
    expect(handoverRequestRefusal('GET', '/api/business-hours')).toBeNull()
  })

  it('refuses a guest link write in guest words, and keeps consent choices open', async () => {
    const paid = await proxy(new NextRequest('https://example.com/g/token/table-manage/action', { method: 'POST' }))
    expect(paid.status).toBe(503)
    await expect(paid.text()).resolves.toBe('This can no longer be done on this page. Please contact us.')
    expect(handoverRequestRefusal('POST', '/g/token/email-capture/action')).toBeNull()
    expect(handoverRequestRefusal('GET', '/g/token/table-manage/action')).toBeNull()
  })

  it('accounts for every write route outside the API', () => {
    const unplaced = routesUnder('src/app')
      .filter((file) => !file.startsWith(join('src', 'app', 'api')))
      .filter((file) => /export (async function|const) (POST|PUT|PATCH|DELETE)\b/.test(readFileSync(file, 'utf8')))
      .map((file) => file.replace('src/app', '').replace('/route.ts', ''))
      .filter((path) => !handoverRequestRefusal('POST', path))
    // Signing in, and consent choices.
    expect(unplaced.sort()).toEqual(['/auth/confirm', '/g/[token]/email-capture/action'])
  })

  it('accounts for every scheduled job', () => {
    const scheduled = (JSON.parse(readFileSync('vercel.json', 'utf8')) as { crons: Array<{ path: string }> }).crons
      .map((cron) => cron.path.split('?')[0])
      .filter((path) => !stoppedJobModule(path))
    expect(scheduled.sort()).toEqual([
      '/api/cron/cleanup-rate-limits', '/api/cron/communications-monitor', '/api/cron/invoice-paypal-reconciliation',
      '/api/cron/paypal-webhook-health', '/api/cron/scheduled-jobs-check',
    ])
  })

  it('stops a write and a job at the proxy', async () => {
    const write = await proxy(new NextRequest('https://example.com/api/table-bookings', { method: 'POST' }))
    expect(write.status).toBe(503)
    await expect(write.json()).resolves.toMatchObject({ success: false, error: { code: 'READ_ONLY' } })
    const job = await proxy(new NextRequest('https://example.com/api/cron/recurring-invoices'))
    expect(job.status).toBe(200)
    await expect(job.json()).resolves.toMatchObject({ skipped: 'read_only' })
  })
})
