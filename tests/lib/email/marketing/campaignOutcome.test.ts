import { describe, expect, it, vi } from 'vitest'

import { deriveCampaignOutcome, reconcileCampaignCounts, type CampaignOutcomeInput } from '@/lib/email/marketing/campaign-outcome'
import { getCampaignStats } from '@/services/marketing-campaigns'
import { FakeDb } from '../../insights/helpers/fake-db'

/** Email 2027 brief, A04: every campaign gets an explicit outcome, never an empty success. */

const adminDb = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminDb.current }))

function input(overrides: Partial<CampaignOutcomeInput>): CampaignOutcomeInput {
  return {
    campaignStatus: 'completed',
    kind: 'one_off',
    recipients: 0,
    sent: 0,
    failed: 0,
    needsReview: 0,
    pending: 0,
    sendingNow: 0,
    skipped: 0,
    skippedByReason: {},
    ...overrides,
  }
}

describe('deriveCampaignOutcome', () => {
  it('queue-01 / row 27: 274 addressed, six capped, two booked, 266 failed, zero sent shows Failed with an alert', () => {
    const outcome = deriveCampaignOutcome(input({
      recipients: 274,
      failed: 266,
      skipped: 8,
      skippedByReason: { frequency_cap: 6, already_booked: 2 },
    }))

    expect(outcome.kind).toBe('failed')
    expect(outcome.label).toBe('Failed')
    expect(outcome.tone).toBe('danger')
    expect(outcome.alert).toBe(true)
    expect(outcome.alertReasons).toEqual(expect.arrayContaining(['266 sends failed', 'nothing was sent although people were expected to receive it']))
    // Nothing is unexplained: every row is accounted for.
    expect(outcome.reconciliation).toEqual({ addressed: 274, accounted: 274, unassigned: 0, unknownSkipReasons: {} })
    expect(outcome.summary).toBe('Addressed 274: 0 sent, 8 skipped (2 already booked, 6 frequency cap), 266 failed, 0 need review, 0 still queued.')
  })

  it('Completed as planned when everyone was sent or skipped for a reason', () => {
    const outcome = deriveCampaignOutcome(input({ recipients: 10, sent: 8, skipped: 2, skippedByReason: { frequency_cap: 2 } }))
    expect(outcome).toMatchObject({ kind: 'completed_as_planned', label: 'Completed as planned', tone: 'success', alert: false })
  })

  it('All excluded when nobody was eligible, and when every row was skipped for a reason', () => {
    expect(deriveCampaignOutcome(input({ recipients: 0 }))).toMatchObject({ kind: 'all_excluded', label: 'All excluded', alert: false })
    expect(deriveCampaignOutcome(input({ recipients: 3, skipped: 3, skippedByReason: { unsubscribed: 3 } }))).toMatchObject({ kind: 'all_excluded', alert: false })
  })

  it('Partial when some were sent and some failed', () => {
    const outcome = deriveCampaignOutcome(input({ recipients: 10, sent: 7, failed: 3 }))
    expect(outcome).toMatchObject({ kind: 'partial', label: 'Partial', alert: true })
  })

  it('Held when rows wait on a person, when paused, or when rows are queued on a closed campaign', () => {
    expect(deriveCampaignOutcome(input({ recipients: 2, needsReview: 2 })).kind).toBe('held')
    expect(deriveCampaignOutcome(input({ campaignStatus: 'paused', recipients: 5, pending: 5 })).kind).toBe('held')
    const stale = deriveCampaignOutcome(input({ recipients: 5, sent: 2, pending: 3 }))
    expect(stale).toMatchObject({ kind: 'held', alert: true })
    expect(stale.alertReasons).toContain('3 recipients still queued on a closed campaign')
  })

  it('does not alert while a campaign is still sending, or for an ongoing lifecycle campaign', () => {
    expect(deriveCampaignOutcome(input({ campaignStatus: 'sending', recipients: 5, pending: 5 }))).toMatchObject({ kind: 'in_progress', alert: false })
    expect(deriveCampaignOutcome(input({ campaignStatus: 'sending', kind: 'lifecycle', recipients: 5, sent: 5 }))).toMatchObject({ kind: 'ongoing', alert: false })
    expect(deriveCampaignOutcome(input({ campaignStatus: 'draft' }))).toMatchObject({ kind: 'not_started', alert: false })
  })

  it('surfaces unassigned rows and unknown skip reasons rather than absorbing them', () => {
    const recon = reconcileCampaignCounts(input({ recipients: 12, sent: 8, skipped: 3, skippedByReason: { frequency_cap: 1, unknown: 1, brand_new_reason: 1 } }))
    expect(recon).toEqual({ addressed: 12, accounted: 11, unassigned: 1, unknownSkipReasons: { unknown: 1, brand_new_reason: 1 } })

    const outcome = deriveCampaignOutcome(input({ recipients: 12, sent: 8, skipped: 3, skippedByReason: { frequency_cap: 1, unknown: 1, brand_new_reason: 1 } }))
    expect(outcome.alert).toBe(true)
    expect(outcome.alertReasons).toEqual(expect.arrayContaining(['1 recipient row not accounted for by any status', '2 skips with no recognised reason']))
    expect(outcome.summary).toContain('1 unassigned')
  })

  it('counts skips missing from the per-reason breakdown as unrecorded', () => {
    expect(reconcileCampaignCounts(input({ recipients: 4, skipped: 4, skippedByReason: { frequency_cap: 1 } })).unknownSkipReasons).toEqual({ unrecorded: 3 })
  })

  it('flags an addressed count more than 20% below the approved forecast for review', () => {
    const outcome = deriveCampaignOutcome(input({ recipients: 70, sent: 70, approvedForecast: 100 }))
    expect(outcome).toMatchObject({ kind: 'completed_as_planned', alert: true, tone: 'warning' })
    expect(deriveCampaignOutcome(input({ recipients: 80, sent: 80, approvedForecast: 100 })).alert).toBe(false)
  })
})

describe('getCampaignStats outcome, row 27 fixture', () => {
  it('renders six capped, two booked, 266 failed and zero sent as Failed with a clear alert', async () => {
    const id = '00000000-0000-4000-8000-000000000027'
    const recipients: Record<string, unknown>[] = []
    for (let i = 0; i < 266; i += 1) recipients.push({ id: `r-f${i}`, campaign_id: id, status: 'failed', skip_reason: null, email_message_id: null })
    for (let i = 0; i < 6; i += 1) recipients.push({ id: `r-c${i}`, campaign_id: id, status: 'skipped', skip_reason: 'frequency_cap', email_message_id: null })
    for (let i = 0; i < 2; i += 1) recipients.push({ id: `r-b${i}`, campaign_id: id, status: 'skipped', skip_reason: 'already_booked', email_message_id: null })

    adminDb.current = new FakeDb({
      marketing_campaigns: [{
        id, name: 'Synthetic seven-day reminder', subject: 'Subject', preheader: null, status: 'completed', kind: 'one_off',
        audience_type: 'customer', audience: { include_tags: [], exclude_tags: [] }, link_map: {}, utm_campaign: null,
        approved_recipient_count: 274,
        scheduled_for: '2026-11-13T12:00:00.000Z', created_at: '2026-11-06T09:00:00.000Z', updated_at: '2026-11-14T09:00:00.000Z',
      }],
      marketing_campaign_recipients: recipients,
      email_messages: [],
      customers: [],
      business_contacts: [],
      short_links: [],
      short_link_clicks: [],
      analytics_events: [],
      marketing_conversions: [],
    }).asDb()

    const stats = await getCampaignStats(id)

    expect(stats).toMatchObject({ recipients: 274, sent: 0, failed: 266, skipped: 8, skippedByReason: { frequency_cap: 6, already_booked: 2 } })
    expect(stats.outcome).toMatchObject({ kind: 'failed', label: 'Failed', alert: true })
    expect(stats.outcome.reconciliation.unassigned).toBe(0)
  })
})
