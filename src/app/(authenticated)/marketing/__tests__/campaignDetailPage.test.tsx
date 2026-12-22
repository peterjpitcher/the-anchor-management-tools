import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/marketing-campaigns', () => ({
  getMarketingCampaign: vi.fn(),
  getMarketingCampaignAudienceDrift: vi.fn(),
  getMarketingCampaignLinkPerformance: vi.fn(),
  getMarketingCampaignStats: vi.fn(),
  getMarketingLifecycleStats: vi.fn(),
  listMarketingCampaignRecipients: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw new Error(`Redirect: ${url}`) }),
  notFound: vi.fn(() => { throw new Error('Not found') }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))
// The page's sections are not under test here, only how it decides what to render.
vi.mock('../campaigns/[id]/CampaignSections', () => ({
  CampaignPreview: () => null,
  CampaignRecipients: () => null,
  CampaignResults: () => null,
  CampaignSummaryCard: () => null,
  CardFallback: () => null,
}))
vi.mock('../campaigns/[id]/CampaignActions', () => ({
  CampaignHeaderActions: () => null,
  CampaignLifecyclePanel: () => null,
}))

import { checkUserPermission } from '@/app/actions/rbac'
import {
  getMarketingCampaign,
  getMarketingCampaignAudienceDrift,
  getMarketingCampaignLinkPerformance,
  getMarketingCampaignStats,
  getMarketingLifecycleStats,
  listMarketingCampaignRecipients,
} from '@/app/actions/marketing-campaigns'
import MarketingCampaignDetailPage from '../campaigns/[id]/page'

const ID = '00000000-0000-4000-8000-000000000001'
const open = (id: string) =>
  MarketingCampaignDetailPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) })

describe('campaign detail page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(checkUserPermission).mockResolvedValue(true)
    vi.mocked(getMarketingCampaignStats).mockResolvedValue({ data: undefined })
    vi.mocked(getMarketingCampaignLinkPerformance).mockResolvedValue({ data: [] })
    vi.mocked(listMarketingCampaignRecipients).mockResolvedValue({ data: { recipients: [], total: 0 } } as never)
  })

  it('is a 404 for a campaign that does not exist', async () => {
    vi.mocked(getMarketingCampaign).mockResolvedValue({ error: 'Campaign not found' })
    await expect(open(ID)).rejects.toThrow('Not found')
  })

  it('is a 404 for an id that cannot be a campaign, without asking the database', async () => {
    await expect(open('not-a-uuid')).rejects.toThrow('Not found')
    expect(getMarketingCampaign).not.toHaveBeenCalled()
    expect(getMarketingCampaignStats).not.toHaveBeenCalled()
  })

  it('redirects before a 404 when the user cannot view marketing', async () => {
    vi.mocked(checkUserPermission).mockResolvedValue(false)
    vi.mocked(getMarketingCampaign).mockResolvedValue({ error: 'Insufficient permissions' })
    await expect(open(ID)).rejects.toThrow('Redirect: /unauthorized')
  })

  it('starts the slow reads together with the campaign, and the dependent reads together after it', async () => {
    vi.mocked(getMarketingCampaign).mockResolvedValue({
      data: { id: ID, name: 'Return visit', subject: 's', status: 'scheduled', kind: 'lifecycle', scheduledFor: null },
    } as never)
    vi.mocked(getMarketingCampaignAudienceDrift).mockResolvedValue({ data: undefined })
    vi.mocked(getMarketingLifecycleStats).mockResolvedValue({ data: undefined })

    await open(ID)

    for (const read of [getMarketingCampaignStats, getMarketingCampaignLinkPerformance, getMarketingCampaignAudienceDrift, getMarketingLifecycleStats]) {
      expect(read).toHaveBeenCalledWith(ID)
    }
    expect(listMarketingCampaignRecipients).toHaveBeenCalledWith(ID, { page: 1, pageSize: 50 })
  })
})
