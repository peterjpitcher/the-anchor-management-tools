import { beforeEach, describe, expect, it, vi } from 'vitest'

const createAdminClientMock = vi.fn()
const sendEmailMock = vi.fn()
const claimMock = vi.fn()
const persistMock = vi.fn()
const releaseMock = vi.fn()

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => createAdminClientMock() }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: (...args: unknown[]) => sendEmailMock(...args) }))
vi.mock('@/lib/api/idempotency', () => ({
  computeIdempotencyRequestHash: vi.fn(() => 'hash'),
  claimIdempotencyKey: (...args: unknown[]) => claimMock(...args),
  persistIdempotencyResponse: (...args: unknown[]) => persistMock(...args),
  releaseIdempotencyClaim: (...args: unknown[]) => releaseMock(...args),
}))

import { sendRotaWeekEmails } from '@/lib/rota/send-rota-emails'

function query(result: { data: unknown; error: null }) {
  const builder: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'in', 'not', 'order']) builder[method] = vi.fn(() => builder)
  builder.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject)
  return builder
}

const EMPLOYEES = [
  { employee_id: 'emp-1', first_name: 'Alex', last_name: 'Rowe', preferred_name: null, email_address: 'alex@example.com', status: 'Active', employment_end_date: null },
  { employee_id: 'emp-2', first_name: 'Sam', last_name: 'Lee', preferred_name: null, email_address: 'sam@example.com', status: 'Active', employment_end_date: null },
]
const SHIFTS = [
  { employee_id: 'emp-1', shift_date: '2026-12-21', start_time: '09:00', end_time: '17:00', department: 'bar', name: 'Bar', is_open_shift: false },
  { employee_id: 'emp-2', shift_date: '2026-12-22', start_time: '12:00', end_time: '20:00', department: 'kitchen', name: 'Kitchen', is_open_shift: false },
]

function installClient() {
  let publishedReads = 0
  createAdminClientMock.mockReturnValue({
    from: (table: string) => {
      if (table === 'employees') return query({ data: EMPLOYEES, error: null })
      if (table === 'rota_published_shifts') {
        publishedReads += 1
        return query({ data: publishedReads === 1 ? SHIFTS : [], error: null })
      }
      if (table === 'rota_email_log') return { insert: vi.fn().mockResolvedValue({ error: null }) }
      throw new Error(`Unexpected table ${table}`)
    },
  })
}

describe('Sunday staff rota email claims', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installClient()
    sendEmailMock.mockResolvedValue({ success: true, messageId: 'm-1' })
    claimMock.mockResolvedValue({ state: 'claimed' })
    persistMock.mockResolvedValue(undefined)
    releaseMock.mockResolvedValue(undefined)
  })

  it('claims each employee for the week before sending, and keeps the claim once sent', async () => {
    const result = await sendRotaWeekEmails('week-1', '2026-12-21', { onceKeyPrefix: 'rota_staff_email_cron' })

    expect(result).toEqual({ sent: 2, errors: 0, alreadySent: 0 })
    expect(claimMock.mock.calls.map(call => call[1]).sort()).toEqual([
      'rota_staff_email_cron:week-1:emp-1',
      'rota_staff_email_cron:week-1:emp-2',
    ])
    expect(persistMock).toHaveBeenCalledTimes(2)
    expect(releaseMock).not.toHaveBeenCalled()
  })

  it('does not email anyone a second time when the cron runs again', async () => {
    claimMock.mockResolvedValue({ state: 'replay', response: { state: 'sent' } })

    const result = await sendRotaWeekEmails('week-1', '2026-12-21', { onceKeyPrefix: 'rota_staff_email_cron' })

    expect(result).toEqual({ sent: 0, errors: 0, alreadySent: 2 })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('gives the claim back when the email definitely did not go, so the next run retries', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'refused', code: 'email_suspended' })

    const result = await sendRotaWeekEmails('week-1', '2026-12-21', { onceKeyPrefix: 'rota_staff_email_cron' })

    expect(result).toEqual({ sent: 0, errors: 2, alreadySent: 0 })
    expect(releaseMock).toHaveBeenCalledTimes(2)
    expect(persistMock).not.toHaveBeenCalled()
  })

  it('keeps the claim when the outcome is uncertain, so it is never re-sent automatically', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'timed out', uncertain: true })

    await sendRotaWeekEmails('week-1', '2026-12-21', { onceKeyPrefix: 'rota_staff_email_cron' })

    expect(persistMock).toHaveBeenCalledTimes(2)
    expect(releaseMock).not.toHaveBeenCalled()
  })

  it('does not send when the claim itself cannot be made', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    claimMock.mockRejectedValue(new Error('db down'))

    const result = await sendRotaWeekEmails('week-1', '2026-12-21', { onceKeyPrefix: 'rota_staff_email_cron' })

    expect(result).toEqual({ sent: 0, errors: 2, alreadySent: 0 })
    expect(sendEmailMock).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('publish (no prefix) sends without claiming', async () => {
    const result = await sendRotaWeekEmails('week-1', '2026-12-21')

    expect(result).toEqual({ sent: 2, errors: 0 })
    expect(claimMock).not.toHaveBeenCalled()
  })
})
