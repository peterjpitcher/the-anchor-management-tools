import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/app/actions/sms', () => ({ sendSms: vi.fn() }))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { sendSms } from '@/app/actions/sms'
import { retrySmsFailureFromForm } from '@/app/(authenticated)/settings/sms-failures/actions'

type Update = { values: Record<string, unknown>; filters: Array<[string, unknown]> }

function setUp({ claimed }: { claimed: boolean }) {
  const updates: Update[] = []
  ;(createClient as Mock).mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'u-1', email: 'm@example.com' } } }) },
  })
  ;(checkUserPermission as Mock).mockResolvedValue(true)
  ;(createAdminClient as Mock).mockReturnValue({
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'msg-1', customer_id: 'c-1', to_number: '+447700900001', body: 'Hi', status: 'failed', template_key: null },
            error: null,
          }),
        })),
      })),
      update: vi.fn((values: Record<string, unknown>) => {
        const update: Update = { values, filters: [] }
        updates.push(update)
        const chain: any = {
          eq: vi.fn((column: string, value: unknown) => {
            update.filters.push([column, value])
            return chain
          }),
          select: vi.fn(() => ({
            maybeSingle: vi.fn().mockResolvedValue({ data: claimed ? { id: 'msg-1' } : null, error: null }),
          })),
          then: (resolve: (value: unknown) => void) => resolve({ error: null }),
        }
        return chain
      }),
    })),
  })
  return updates
}

function form() {
  const formData = new FormData()
  formData.set('message_id', 'msg-1')
  return formData
}

describe('SMS failure retry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('claims the row before sending, then marks it retried', async () => {
    const updates = setUp({ claimed: true })
    ;(sendSms as Mock).mockResolvedValue({ success: true, sid: 'SM1' })

    await expect(retrySmsFailureFromForm(form())).resolves.toEqual({ success: true })

    expect(updates[0].values).toMatchObject({ status: 'retrying' })
    expect(updates[0].filters).toContainEqual(['status', 'failed'])
    expect(updates[1].values).toMatchObject({ status: 'retried' })
    expect(updates[1].filters).toContainEqual(['status', 'retrying'])
  })

  it('does not send when another click already claimed the row', async () => {
    setUp({ claimed: false })
    const result = await retrySmsFailureFromForm(form())
    expect(result).toEqual({ error: 'This message is already being retried or is no longer failed' })
    expect(sendSms).not.toHaveBeenCalled()
  })

  it('puts the row back to failed and returns the error when the send fails', async () => {
    const updates = setUp({ claimed: true })
    ;(sendSms as Mock).mockResolvedValue({ error: 'Quiet hours' })

    await expect(retrySmsFailureFromForm(form())).resolves.toEqual({ error: 'Quiet hours' })
    expect(updates[1].values).toMatchObject({ status: 'failed' })
    expect(updates[1].filters).toContainEqual(['status', 'retrying'])
  })
})
