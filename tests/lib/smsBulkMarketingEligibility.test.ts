import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/twilio', () => ({
  sendSMS: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { sendSMS } from '@/lib/twilio'
import { getMarketingSmsIneligibleReason, sendBulkSms } from '@/lib/sms/bulk'

describe('bulk SMS marketing eligibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('only sends to customers with sms_opt_in + marketing_sms_opt_in and non-blocked sms_status', async () => {
    const customersIn = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'customer-1',
          first_name: 'Alex',
          last_name: null,
          mobile_e164: '+447700900111',
          mobile_number: '+447700900111',
          sms_opt_in: true,
          marketing_sms_opt_in: true,
          sms_status: 'active',
        },
        {
          id: 'customer-2',
          first_name: 'Blake',
          last_name: null,
          mobile_e164: '+447700900222',
          mobile_number: '+447700900222',
          sms_opt_in: true,
          marketing_sms_opt_in: false,
          sms_status: 'active',
        },
        {
          id: 'customer-3',
          first_name: 'Casey',
          last_name: null,
          mobile_e164: '+447700900333',
          mobile_number: '+447700900333',
          sms_opt_in: true,
          marketing_sms_opt_in: true,
          sms_status: 'opted_out',
        },
        {
          // Replied NOEVENTS, but the opt-in flag was switched back on: the refusal wins.
          id: 'customer-4',
          first_name: 'Drew',
          last_name: null,
          mobile_e164: '+447700900444',
          mobile_number: '+447700900444',
          sms_opt_in: true,
          marketing_sms_opt_in: true,
          marketing_sms_opted_out_at: '2026-11-25T10:00:00Z',
          sms_status: 'active',
        },
      ],
      error: null,
    })

    const customersSelect = vi.fn().mockReturnValue({ in: customersIn })

    ;(createAdminClient as unknown as Mock).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'customers') {
          return { select: customersSelect }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    ;(sendSMS as unknown as Mock).mockResolvedValue({
      success: true,
      sid: 'SM123',
      deferred: false,
      suppressed: false,
    })

    const result = await sendBulkSms({
      customerIds: ['customer-1', 'customer-2', 'customer-3', 'customer-4'],
      message: 'Hello!',
      bulkJobId: 'bulk-job-1',
    })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.sent).toBe(1)
      expect(result.failed).toBe(0)
      expect(result.total).toBe(1)
    }

    expect(sendSMS).toHaveBeenCalledTimes(1)
    expect(sendSMS).toHaveBeenCalledWith(
      '+447700900111',
      'Hello!',
      expect.objectContaining({
        customerId: 'customer-1',
      }),
    )
  })

  it('fails closed when no customers are eligible for marketing SMS', async () => {
    const customersIn = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'customer-1',
          first_name: 'Alex',
          last_name: null,
          mobile_e164: '+447700900111',
          mobile_number: '+447700900111',
          sms_opt_in: true,
          marketing_sms_opt_in: false,
          sms_status: 'active',
        },
      ],
      error: null,
    })

    const customersSelect = vi.fn().mockReturnValue({ in: customersIn })

    ;(createAdminClient as unknown as Mock).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'customers') {
          return { select: customersSelect }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    const result = await sendBulkSms({
      customerIds: ['customer-1'],
      message: 'Hello!',
    })

    expect(result).toEqual({
      success: false,
      error: 'No customers eligible for marketing SMS',
    })
    expect(sendSMS).not.toHaveBeenCalled()
  })

  it('blocks event-scoped bulk SMS when promotional SMS is disabled for the event', async () => {
    const customersIn = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'customer-1',
          first_name: 'Alex',
          last_name: null,
          mobile_e164: '+447700900111',
          mobile_number: '+447700900111',
          sms_opt_in: true,
          marketing_sms_opt_in: true,
          sms_status: 'active',
        },
      ],
      error: null,
    })
    const customersSelect = vi.fn().mockReturnValue({ in: customersIn })
    const eventMaybeSingle = vi.fn().mockResolvedValue({
      data: {
        name: 'World Cup 2026: England vs Croatia (Group L)',
        date: '2026-06-17',
        time: '21:00',
        promo_sms_enabled: false,
      },
      error: null,
    })
    const eventEq = vi.fn().mockReturnValue({ maybeSingle: eventMaybeSingle })
    const eventSelect = vi.fn().mockReturnValue({ eq: eventEq })

    ;(createAdminClient as unknown as Mock).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'customers') {
          return { select: customersSelect }
        }
        if (table === 'events') {
          return { select: eventSelect }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    const result = await sendBulkSms({
      customerIds: ['customer-1'],
      message: 'England match tonight',
      eventId: 'event-world-cup',
    })

    expect(result).toEqual({
      success: false,
      error: 'Promotional SMS is disabled for this event',
    })
    expect(eventSelect).toHaveBeenCalledWith('name, date, time, promo_sms_enabled')
    expect(sendSMS).not.toHaveBeenCalled()
  })

  it('fails closed when customer lookup errors', async () => {
    const customersIn = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'db down' },
    })

    const customersSelect = vi.fn().mockReturnValue({ in: customersIn })

    ;(createAdminClient as unknown as Mock).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'customers') {
          return { select: customersSelect }
        }
        throw new Error(`Unexpected table: ${table}`)
      }),
    })

    const result = await sendBulkSms({
      customerIds: ['customer-1'],
      message: 'Hello!',
    })

    expect(result).toEqual({
      success: false,
      error: 'Failed to load customers for bulk SMS',
    })
    expect(sendSMS).not.toHaveBeenCalled()
  })
})

describe('getMarketingSmsIneligibleReason', () => {
  const eligible = {
    mobile_e164: '+447700900123',
    mobile_number: null,
    sms_opt_in: true,
    marketing_sms_opt_in: true,
    marketing_sms_opted_out_at: null,
    sms_status: 'active',
  }

  it('passes a customer who meets every rule, including a null sms_status on an older row', () => {
    expect(getMarketingSmsIneligibleReason(eligible)).toBeNull()
    expect(getMarketingSmsIneligibleReason({ ...eligible, sms_status: null })).toBeNull()
  })

  it('names the first rule a customer fails', () => {
    expect(getMarketingSmsIneligibleReason({ ...eligible, mobile_e164: ' ', mobile_number: null })).toBe('no_mobile')
    expect(getMarketingSmsIneligibleReason({ ...eligible, sms_opt_in: null })).toBe('no_sms_opt_in')
    expect(getMarketingSmsIneligibleReason({ ...eligible, marketing_sms_opt_in: false })).toBe('no_marketing_sms_opt_in')
    expect(
      getMarketingSmsIneligibleReason({ ...eligible, marketing_sms_opted_out_at: '2026-03-01T10:00:00Z' })
    ).toBe('marketing_sms_refused')
    expect(getMarketingSmsIneligibleReason({ ...eligible, sms_status: 'sms_deactivated' })).toBe('sms_status_blocked')
  })
})
