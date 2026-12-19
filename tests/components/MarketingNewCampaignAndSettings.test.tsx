import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const push = vi.hoisted(() => vi.fn())
const createMarketingCampaign = vi.hoisted(() => vi.fn())
const updateMarketingSettings = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => '/marketing/settings',
}))
vi.mock('@/app/actions/marketing-campaigns', () => ({
  createMarketingCampaign,
  lintMarketingCampaignContent: vi.fn(),
  updateMarketingSettings,
}))
vi.mock('@/app/actions/marketing-contacts', () => ({
  previewMarketingAudience: vi.fn().mockResolvedValue({ data: { eligibleCount: 3, excludedCounts: { notEligible: 0, unsubscribed: 0, doNotContact: 0, suppressed: 0 } } }),
}))

import { NewCampaignClient } from '@/app/(authenticated)/marketing/campaigns/new/NewCampaignClient'
import { MarketingSettingsClient } from '@/app/(authenticated)/marketing/settings/MarketingSettingsClient'
import type { MarketingSettings } from '@/types/marketing'

beforeEach(() => {
  push.mockReset()
  createMarketingCampaign.mockReset()
  updateMarketingSettings.mockReset()
})
afterEach(cleanup)

function fillBasics() {
  fireEvent.change(screen.getByLabelText(/^Campaign name/), { target: { value: 'October news' } })
  fireEvent.change(screen.getByLabelText(/^Subject line/), { target: { value: 'What is on' } })
  fireEvent.change(screen.getByLabelText(/^Preheader/), { target: { value: 'Quiz, music and more' } })
  fireEvent.change(screen.getByLabelText('Or paste the JSON here'), { target: { value: '{"blocks":[]}' } })
}

describe('NewCampaignClient', () => {
  it('cannot schedule from the form: it saves a draft and opens it', async () => {
    createMarketingCampaign.mockResolvedValue({ success: true, data: { id: 'camp-1' } })
    render(<NewCampaignClient tags={[]} canSend />)

    expect(screen.queryByRole('button', { name: /Schedule/ })).toBeNull()
    expect(screen.queryByLabelText(/Send at/)).toBeNull()

    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: 'Create Campaign' }))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/marketing/campaigns/camp-1'))
  })

  it('shows missing basics next to their fields', () => {
    render(<NewCampaignClient tags={[]} canSend={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Create Campaign' }))

    expect(screen.getByText('Give the campaign a name.')).toBeInTheDocument()
    expect(screen.getByText('Write the subject line people will see.')).toBeInTheDocument()
    expect(createMarketingCampaign).not.toHaveBeenCalled()
  })

  it('keeps a permission refusal out of the content problem list', async () => {
    createMarketingCampaign.mockResolvedValue({ error: 'Insufficient permissions' })
    render(<NewCampaignClient tags={[]} canSend />)
    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: 'Create Campaign' }))

    expect(await screen.findByText('The campaign was not saved')).toBeInTheDocument()
    expect(screen.queryByText('This content cannot be used yet')).toBeNull()
  })

  it('lists content problems block by block', async () => {
    createMarketingCampaign.mockResolvedValue({ error: 'Campaign content is invalid. block 2 (hero_image): url: Required' })
    render(<NewCampaignClient tags={[]} canSend />)
    fillBasics()
    fireEvent.click(screen.getByRole('button', { name: 'Create Campaign' }))

    expect(await screen.findByText('This content cannot be used yet')).toBeInTheDocument()
    expect(screen.getByText(/Block 2/)).toBeInTheDocument()
  })

  it('warns before the page unloads once something has been typed', () => {
    render(<NewCampaignClient tags={[]} canSend />)
    const clean = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)

    fireEvent.change(screen.getByLabelText(/^Campaign name/), { target: { value: 'Draft' } })
    const dirty = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirty)
    expect(dirty.defaultPrevented).toBe(true)
  })
})

const SETTINGS: MarketingSettings = {
  sendsEnabled: false,
  sendWindowStartHour: 9,
  sendWindowEndHour: 17,
  sendDays: [1, 2, 3, 4, 5],
  frequencyCapDays: 7,
  batchSize: 50,
  updatedAt: '2026-12-01T09:00:00.000Z',
} as unknown as MarketingSettings

describe('MarketingSettingsClient', () => {
  it('will not switch sending on while marketing email is not configured, and says why', () => {
    render(<MarketingSettingsClient settings={SETTINGS} readiness={{ ok: false, missing: ['RESEND_API_KEY'] }} />)
    expect(screen.getByRole('switch')).toBeDisabled()
    expect(screen.getByText(/cannot be switched on until marketing email is configured/)).toBeInTheDocument()
  })

  it('still lets sending be switched off when it is on', () => {
    render(
      <MarketingSettingsClient
        settings={{ ...SETTINGS, sendsEnabled: true }}
        readiness={{ ok: false, missing: ['RESEND_API_KEY'] }}
      />,
    )
    expect(screen.getByRole('switch')).not.toBeDisabled()
  })

  it('shows send window problems next to the fields instead of saving', () => {
    render(<MarketingSettingsClient settings={SETTINGS} readiness={{ ok: true, from: 'a@b.test', replyTo: null }} />)
    fireEvent.change(screen.getByLabelText('Emails per batch'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Send Window' }))
    expect(screen.getByText('Enter a number from 1 to 200.')).toBeInTheDocument()
    expect(updateMarketingSettings).not.toHaveBeenCalled()
  })
})
