import { describe, expect, it } from 'vitest'

import { isLifecycleCampaignDue } from '../lifecycle-send'

// The cron reads 30 days of venue hours only when a return-visit campaign can be promoted on
// this run, using the same test as promote_due_marketing_campaigns.

// Thursday 17 December 2026, 15:30 in London (GMT, so the same in UTC).
const THURSDAY_1530 = new Date('2026-12-17T15:30:00Z')

describe('isLifecycleCampaignDue', () => {
  const row = { send_days: [2, 4], promote_at_local: '15:00:00', last_promoted_on: '2026-12-15' }

  it('is due on a send day after the promotion time, not yet promoted today', () => {
    expect(isLifecycleCampaignDue(row, THURSDAY_1530)).toBe(true)
  })

  it('is not due before the promotion time', () => {
    expect(isLifecycleCampaignDue({ ...row, promote_at_local: '16:00:00' }, THURSDAY_1530)).toBe(false)
  })

  it('is not due on a day that is not a send day', () => {
    expect(isLifecycleCampaignDue({ ...row, send_days: [1, 2, 3, 5] }, THURSDAY_1530)).toBe(false)
  })

  it('is not due once promoted today', () => {
    expect(isLifecycleCampaignDue({ ...row, last_promoted_on: '2026-12-17' }, THURSDAY_1530)).toBe(false)
  })

  it('reads the London day, not UTC, in summer time', () => {
    // 23:30 UTC on Monday 6 July 2026 is 00:30 on Tuesday in London.
    const lateMonday = new Date('2026-07-06T23:30:00Z')
    expect(isLifecycleCampaignDue({ send_days: [2], promote_at_local: '00:00', last_promoted_on: null }, lateMonday)).toBe(true)
    expect(isLifecycleCampaignDue({ send_days: [1], promote_at_local: '00:00', last_promoted_on: null }, lateMonday)).toBe(false)
  })

  it('is never due without its schedule', () => {
    expect(isLifecycleCampaignDue({ send_days: null, promote_at_local: '00:00:00', last_promoted_on: null }, THURSDAY_1530)).toBe(false)
    expect(isLifecycleCampaignDue({ send_days: [4], promote_at_local: null, last_promoted_on: null }, THURSDAY_1530)).toBe(false)
  })
})
