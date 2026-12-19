import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The sent-messages panel shows guests' phone numbers and SMS bodies. The messages table keeps
 * those behind messages.view, so the action needs it as well as events.view.
 */

const permissions = vi.hoisted(() => ({ granted: new Set<string>() }))
const getSentMessages = vi.hoisted(() => vi.fn())

vi.mock('@/app/actions/rbac', () => ({
  checkUserPermission: vi.fn(async (module: string, action: string) => permissions.granted.has(`${module}.${action}`)),
}))
vi.mock('@/services/event-marketing', () => ({ EventMarketingService: { getSentMessages } }))

import { getEventMarketingMessages } from '@/app/actions/event-marketing-messages'

describe('getEventMarketingMessages', () => {
  beforeEach(() => {
    permissions.granted = new Set()
    getSentMessages.mockReset()
    getSentMessages.mockResolvedValue([{ id: 'm-1' }])
  })

  it('refuses events.view alone', async () => {
    permissions.granted = new Set(['events.view'])
    const result = await getEventMarketingMessages('event-1')
    expect(result.success).toBe(false)
    expect(getSentMessages).not.toHaveBeenCalled()
  })

  it('returns the messages with events.view and messages.view', async () => {
    permissions.granted = new Set(['events.view', 'messages.view'])
    const result = await getEventMarketingMessages('event-1')
    expect(result).toEqual({ success: true, messages: [{ id: 'm-1' }] })
  })
})
