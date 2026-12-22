import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * WhatsApp has none of the SMS duplicate guard, hourly and daily limits or quiet hours, so it is
 * refused until it is wired through them (bookings review, 19 December 2026). The kill switches are
 * read the same way as for SMS.
 */

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => {
    throw new Error('WhatsApp must not reach the database while it is switched off')
  }),
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

import { sendWhatsApp } from '@/lib/twilio'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('sendWhatsApp', () => {
  it('is refused with a clear reason, and touches nothing', async () => {
    const result = await sendWhatsApp('+447700900123', 'Hello', { customerId: 'cust-1' })
    expect(result).toEqual({
      success: false,
      error: 'WhatsApp sending is switched off until it passes the SMS safety checks',
      code: 'whatsapp_disabled',
    })
  })

  it.each([
    ['SUSPEND_ALL_SMS', '1', {}],
    ['SUSPEND_ALL_COMMS', 'yes', {}],
    ['SUSPEND_EVENT_SMS', 'true', { table_booking_id: 'tb-1' }],
  ])('honours %s=%s like SMS does', async (name, value, metadata) => {
    vi.stubEnv(name, value)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const result = await sendWhatsApp('+447700900123', 'Hello', { customerId: 'cust-1', metadata })

    expect(result).toMatchObject({ success: false, code: 'comms_suspended' })
    warn.mockRestore()
  })
})
