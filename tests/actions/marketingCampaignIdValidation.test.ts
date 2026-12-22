import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Campaign actions refuse an id that is not a UUID before touching the database. */

const getUser = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser } }) }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn(async () => true) }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/services/marketing-campaigns', () => ({
  getCampaign: vi.fn(),
  getCampaignStats: vi.fn(),
  getCampaignAudienceDrift: vi.fn(),
  listRecipients: vi.fn(),
  updateCampaign: vi.fn(),
  scheduleCampaign: vi.fn(),
  pauseCampaign: vi.fn(),
  resumeCampaign: vi.fn(),
  cancelCampaign: vi.fn(),
}))

import * as actions from '@/app/actions/marketing-campaigns'
import * as service from '@/services/marketing-campaigns'

describe('campaign id validation', () => {
  beforeEach(() => {
    getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'staff@example.test' } } })
  })

  it.each([
    ['getMarketingCampaign', () => actions.getMarketingCampaign('nope')],
    ['getMarketingCampaignStats', () => actions.getMarketingCampaignStats('nope')],
    ['getMarketingCampaignAudienceDrift', () => actions.getMarketingCampaignAudienceDrift('nope')],
    ['listMarketingCampaignRecipients', () => actions.listMarketingCampaignRecipients('nope', {})],
    ['updateMarketingCampaign', () => actions.updateMarketingCampaign('nope', {})],
    ['scheduleMarketingCampaign', () => actions.scheduleMarketingCampaign('nope', { scheduledFor: '2027-01-01T10:00:00Z' })],
    ['pauseMarketingCampaign', () => actions.pauseMarketingCampaign('nope')],
    ['resumeMarketingCampaign', () => actions.resumeMarketingCampaign('nope')],
    ['cancelMarketingCampaign', () => actions.cancelMarketingCampaign('nope')],
  ])('%s refuses a non-UUID id', async (_name, call) => {
    expect(await call()).toEqual({ error: 'Invalid campaign id' })
  })

  it('reaches no service function', () => {
    for (const fn of Object.values(service)) {
      expect(fn).not.toHaveBeenCalled()
    }
  })
})
