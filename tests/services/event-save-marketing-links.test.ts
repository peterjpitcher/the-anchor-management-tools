import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Saving an event refreshes its marketing links and warns when any fail. The warning never
 * fired before: the save called a server action that returned { success: false } instead of
 * throwing, and the service swallowed per-channel errors.
 */

const generateLinks = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/services/event-marketing', () => ({ EventMarketingService: { generateLinks } }))

import { refreshMarketingLinksAfterSave } from '@/services/events'

describe('refreshMarketingLinksAfterSave', () => {
  beforeEach(() => {
    generateLinks.mockReset()
  })

  it('returns no warning when every channel worked', async () => {
    generateLinks.mockResolvedValue({ failedChannels: [] })
    await expect(refreshMarketingLinksAfterSave('event-1')).resolves.toBeNull()
    expect(generateLinks).toHaveBeenCalledWith('event-1')
  })

  it('warns when some channels failed', async () => {
    generateLinks.mockResolvedValue({ failedChannels: ['facebook', 'poster'] })
    await expect(refreshMarketingLinksAfterSave('event-1')).resolves.toMatch(/marketing links failed to generate/)
  })

  it('warns, without throwing, when generation fails outright', async () => {
    generateLinks.mockImplementation(async () => {
      throw new Error('Event is missing a slug for marketing links')
    })
    await expect(refreshMarketingLinksAfterSave('event-1')).resolves.toMatch(/marketing links failed to generate/)
  })
})
