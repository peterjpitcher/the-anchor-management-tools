import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('@/lib/env', () => ({ env: {} }))
vi.mock('@/lib/sms/support', () => ({ ensureReplyInstruction: vi.fn((message: string) => message) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/twilio', () => ({ sendSMS: vi.fn() }))
vi.mock('@/lib/messages/sent-by', () => ({
  attachSentBy: vi.fn(async (_client: unknown, rows: unknown[]) => rows),
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { MessageService } from '@/services/messages'

const mockedCreateAdminClient = createAdminClient as unknown as Mock

/** A chain that records every call and resolves to `result`. */
function chain(result: unknown) {
  const calls: Array<[string, unknown[]]> = []
  const self: Record<string, unknown> = {}
  for (const name of ['select', 'eq', 'in', 'or', 'order', 'limit', 'single']) {
    self[name] = (...args: unknown[]) => {
      calls.push([name, args])
      return self
    }
  }
  self.then = (resolve: (value: unknown) => void) => resolve(result)
  return { self, calls }
}

function row(id: string, createdAt: string) {
  return { id, customer_id: 'cust-1', channel: 'sms', direction: 'inbound', status: 'received', created_at: createdAt }
}

describe('MessageService.getCustomerMessages', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reads the newest page newest first, only the thread columns, and returns it oldest first', async () => {
    const rows = Array.from({ length: 51 }, (_, index) =>
      row(`sms:${index}`, new Date(Date.UTC(2026, 0, 31, 12, 0, 0) - index * 60_000).toISOString())
    )
    const { self, calls } = chain({ data: rows, error: null })
    mockedCreateAdminClient.mockReturnValue({ from: vi.fn(() => self) })

    const result = await MessageService.getCustomerMessages('cust-1')

    const select = calls.find(([name]) => name === 'select')![1][0] as string
    expect(select).not.toContain('*')
    expect(select).not.toContain('body_html')
    expect(calls).toContainEqual(['order', ['created_at', { ascending: false }]])
    expect(calls).toContainEqual(['limit', [51]])
    expect(result.hasMore).toBe(true)
    expect(result.messages).toHaveLength(50)
    expect(result.messages[0].id).toBe('sms:49')
    expect(result.messages[49].id).toBe('sms:0')
  })

  it('asks for messages older than the one given', async () => {
    const { self, calls } = chain({ data: [row('sms:1', '2026-01-01T10:00:00.000Z')], error: null })
    mockedCreateAdminClient.mockReturnValue({ from: vi.fn(() => self) })

    const result = await MessageService.getCustomerMessages('cust-1', {
      before: { createdAt: '2026-01-02T10:00:00.000Z', id: 'sms:2' },
    })

    expect(calls).toContainEqual([
      'or',
      ['created_at.lt."2026-01-02T10:00:00.000Z",and(created_at.eq."2026-01-02T10:00:00.000Z",id.lt."sms:2")'],
    ])
    expect(result.hasMore).toBe(false)
  })
})

describe('MessageService.getCustomerSmsStats', () => {
  beforeEach(() => vi.clearAllMocks())

  it('does not read the customer row again when the caller already has it', async () => {
    const from = vi.fn(() => chain({ data: [], error: null, count: 3 }).self)
    mockedCreateAdminClient.mockReturnValue({ from })
    const known = {
      sms_opt_in: true,
      sms_delivery_failures: 0,
      last_sms_failure_reason: null,
      last_successful_sms_at: null,
      sms_deactivated_at: null,
      sms_deactivation_reason: null,
    }

    const result = await MessageService.getCustomerSmsStats('cust-1', known)

    expect(from).not.toHaveBeenCalledWith('customers')
    expect(result.customer).toEqual(known)
    expect(result.stats.totalMessages).toBe(3)
  })

  it('still reads the customer row for callers that pass only the id', async () => {
    const from = vi.fn((table: string) =>
      chain(table === 'customers' ? { data: { sms_opt_in: false }, error: null } : { data: [], error: null, count: 0 }).self
    )
    mockedCreateAdminClient.mockReturnValue({ from })

    const result = await MessageService.getCustomerSmsStats('cust-1')

    expect(from).toHaveBeenCalledWith('customers')
    expect(result.customer).toEqual({ sms_opt_in: false })
  })
})
