import { describe, expect, it } from 'vitest'
import { decideConfirmNudge, type ConfirmNudgeCandidate } from '@/lib/table-bookings/confirm-reminder'

const TODAY = '2026-12-11'

const base: ConfirmNudgeCandidate = {
  status: 'confirmed',
  bookingDate: '2026-12-12',
  guestConfirmedAt: null,
  reminderClaimedToday: true,
  reminderSentThisRun: false,
  emailOpened: false,
  reminderWentBySms: false,
  alreadyNudged: false,
  customer: { phone: '+447700900001', smsActive: true },
}

describe('decideConfirmNudge', () => {
  it('texts an unanswered, unopened, reachable booking', () => {
    expect(decideConfirmNudge(base, TODAY)).toEqual({ send: true })
  })

  it.each([
    ['status_not_confirmable', { status: 'cancelled' }],
    ['already_answered', { guestConfirmedAt: '2026-12-11T12:00:00Z' }],
    ['not_reminded_today', { reminderClaimedToday: false }],
    ['reminded_this_run', { reminderSentThisRun: true }],
    ['not_tomorrow', { bookingDate: '2026-12-13' }],
    ['email_opened', { emailOpened: true }],
    ['reminder_went_by_sms', { reminderWentBySms: true }],
    ['already_nudged', { alreadyNudged: true }],
    ['no_customer', { customer: null }],
    ['no_mobile', { customer: { phone: null, smsActive: true } }],
    ['sms_not_active', { customer: { phone: '+447700900001', smsActive: false } }],
  ] as const)('does not text: %s', (reason, change) => {
    expect(decideConfirmNudge({ ...base, ...change } as ConfirmNudgeCandidate, TODAY)).toEqual({ send: false, reason })
  })
})
