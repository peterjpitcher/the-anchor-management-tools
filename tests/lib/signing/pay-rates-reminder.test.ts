// @vitest-environment node
// The April pay rates reminder: weekly from 1 March until every active band has a rate starting
// 1 April, then it stops; nothing outside the window. London dates. Run under both zones.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb } from '../../helpers/fakeSupabaseDb'

const mocks = vi.hoisted(() => ({ client: null as unknown, notice: vi.fn() }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }))
vi.mock('@/lib/signing/staff-notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/signing/staff-notices')>()),
  sendManagerNotice: mocks.notice,
}))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://management.example.test' }))

import { runPayRatesReminder } from '@/lib/signing/pay-rates-reminder'

let db: FakeDb
function seed(rates: Array<[string, string]> = []): void {
  db = createFakeDb({
    pay_age_bands: [
      { id: 'u18', label: 'Under 18', is_active: true, sort_order: 1 },
      { id: 'a18', label: '18 to 20', is_active: true, sort_order: 2 },
      { id: 'old', label: 'Retired band', is_active: false, sort_order: 3 },
    ],
    pay_band_rates: rates.map(([band_id, effective_from], index) => ({ id: `r${index}`, band_id, hourly_rate: 9, effective_from })),
  })
  mocks.client = db.client
}
const at = (date: string) => ({ now: new Date(`${date}T09:45:00Z`) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.notice.mockResolvedValue({ sent: true, duplicate: false })
  seed()
})

describe('runPayRatesReminder', () => {
  it('sends nothing before 1 March or after 1 April', async () => {
    for (const date of ['2027-02-28', '2027-04-02', '2027-06-15', '2026-12-13']) {
      const run = await runPayRatesReminder(at(date))
      expect(run.inWindow).toBe(false)
      expect(run.sent).toBe(false)
    }
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('starts on 1 March and names the active bands with no 1 April rate', async () => {
    const run = await runPayRatesReminder(at('2027-03-01'))
    expect(run.inWindow).toBe(true)
    expect(run.missingBands).toEqual(['Under 18', '18 to 20'])
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    const call = mocks.notice.mock.calls[0][0]
    expect(call.onceKey).toBe('pay-rates-reminder:2027:0')
    expect(call.email.subject).toBe('Enter the new pay rates before 1 April 2027')
    expect(call.email.text).toContain('Under 18, 18 to 20')
    expect(call.email.text).toContain('in 31 days')
    expect(call.email.text).toContain('https://management.example.test/settings/pay-bands')
  })

  it('uses one key per week, so the same week never sends twice and the next week does', async () => {
    const keys: string[] = []
    for (const date of ['2027-03-01', '2027-03-04', '2027-03-07', '2027-03-08', '2027-03-15', '2027-03-29', '2027-04-01']) {
      await runPayRatesReminder(at(date))
      keys.push(mocks.notice.mock.calls[mocks.notice.mock.calls.length - 1][0].onceKey)
    }
    expect(keys).toEqual([
      'pay-rates-reminder:2027:0', 'pay-rates-reminder:2027:0', 'pay-rates-reminder:2027:0',
      'pay-rates-reminder:2027:1', 'pay-rates-reminder:2027:2', 'pay-rates-reminder:2027:4', 'pay-rates-reminder:2027:4',
    ])
  })

  it('still reminds on 1 April itself, and says the rates were due', async () => {
    await runPayRatesReminder(at('2027-04-01'))
    expect(mocks.notice.mock.calls[0][0].email.text).toContain('were due to start on 1 April 2027')
  })

  it('stops once every active band has a rate starting 1 April, and counts a different date as not entered', async () => {
    seed([['u18', '2027-04-01'], ['a18', '2026-04-01']])
    const partial = await runPayRatesReminder(at('2027-03-10'))
    expect(partial.missingBands).toEqual(['18 to 20'])
    vi.clearAllMocks()
    seed([['u18', '2027-04-01'], ['a18', '2027-04-01']])
    const done = await runPayRatesReminder(at('2027-03-10'))
    expect(done.missingBands).toEqual([])
    expect(done.sent).toBe(false)
    expect(mocks.notice).not.toHaveBeenCalled()
  })

  it('reports not sent, without an error, while an email kill switch is on', async () => {
    mocks.notice.mockResolvedValue({ sent: false, duplicate: false, suspended: true, error: 'Email sending is currently suspended' })
    const run = await runPayRatesReminder(at('2027-03-01'))
    expect(run.sent).toBe(false)
  })

  it('fails the step, so the cron alerts, when the reminder should have gone and did not', async () => {
    mocks.notice.mockResolvedValue({ sent: false, duplicate: false, error: 'Graph is down' })
    await expect(runPayRatesReminder(at('2027-03-01'))).rejects.toThrow('was not sent: Graph is down')
  })

  it('stops with an error when the bands cannot be read', async () => {
    db.failNext({ table: 'pay_age_bands', operation: 'select', message: 'permission denied' })
    await expect(runPayRatesReminder(at('2027-03-01'))).rejects.toThrow('Could not read the pay age bands')
  })
})
