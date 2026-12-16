/**
 * Where the sender gets `requires_booking` from.
 *
 * The claim RPC only returns it from the 20260912 migration onwards, which is drafted and not
 * yet applied. Until it is, the sender resolves the flag itself, so the copy is correct
 * either way and there is no window in which booking-only holders are told to turn up.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const createAdminClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))

const sendEmail = vi.hoisted(() => vi.fn())
vi.mock('@/lib/email/emailService', () => ({ sendEmail }))

const sendSMS = vi.hoisted(() => vi.fn())
vi.mock('@/lib/twilio', () => ({ sendSMS }))

type ClaimRow = Record<string, unknown>

function buildClient(options: {
  claimed: ClaimRow[]
  voucherRows?: Array<Record<string, unknown>>
  voucherLookupError?: boolean
  digitalVoucherIds?: string[]
  digitalLookupError?: boolean
  optedOutCustomerIds?: string[]
  doNotContactEmails?: string[]
  objectionLookupError?: 'customers' | 'do_not_contact'
}) {
  const voucherSelectIn = vi.fn().mockResolvedValue(
    options.voucherLookupError
      ? { data: null, error: { message: 'boom' } }
      : { data: options.voucherRows ?? [], error: null }
  )

  let claimCalls = 0
  const rpc = vi.fn(async (name: string) => {
    if (name === 'voucher_reminders_claim_due') {
      claimCalls += 1
      return {
        data: { success: true, claimed: claimCalls === 1 ? options.claimed : [] },
        error: null,
      }
    }
    return { data: { success: true }, error: null }
  })

  createAdminClient.mockReturnValue({
    rpc,
    from: vi.fn((table: string) => {
      if (table === 'customers') {
        return {
          select: vi.fn((columns: string) => ({
            in: vi.fn().mockResolvedValue(
              columns.includes('marketing_email_opted_out_at') && options.objectionLookupError === 'customers'
                ? { data: null, error: { message: 'boom' } }
                : {
                    data: (options.claimed as Array<{ customer_id?: string; email?: string | null }>).map((row) => ({
                      id: row.customer_id,
                      email: row.email ?? null,
                      email_status: 'valid',
                      email_deactivated_at: null,
                      marketing_email_opted_out_at: (options.optedOutCustomerIds ?? []).includes(row.customer_id ?? '')
                        ? '2026-10-01T09:00:00Z'
                        : null,
                    })),
                    error: null,
                  }
            ),
          })),
        }
      }
      if (table === 'marketing_do_not_contact') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockReturnValue({
              is: vi.fn().mockResolvedValue(
                options.objectionLookupError === 'do_not_contact'
                  ? { data: null, error: { message: 'boom' } }
                  : { data: (options.doNotContactEmails ?? []).map((email) => ({ email_normalised: email })), error: null }
              ),
            }),
          }),
        }
      }
      if (table === 'email_suppressions') {
        return {
          select: vi.fn().mockReturnValue({ in: vi.fn().mockResolvedValue({ data: [], error: null }) }),
        }
      }
      if (table === 'vouchers') {
        return { select: vi.fn().mockReturnValue({ in: voucherSelectIn }) }
      }
      if (table === 'marketing_campaign_recipients') {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValue(
              options.digitalLookupError
                ? { data: null, error: { message: 'boom' } }
                : { data: (options.digitalVoucherIds ?? []).map((id) => ({ voucher_id: id })), error: null }
            ),
          }),
        }
      }
      throw new Error(`Unexpected table: ${table}`)
    }),
  })

  return { voucherSelectIn }
}

function claimRow(extra: ClaimRow = {}): ClaimRow {
  return {
    reminder_id: 'reminder-1',
    voucher_id: 'voucher-1',
    voucher_number: 'V-0001',
    reminder_kind: 'pre_expiry_7',
    scheduled_for: '2026-10-03',
    customer_id: 'customer-1',
    first_name: 'Sam',
    last_name: 'Patel',
    email: 'sam@example.com',
    mobile_e164: '+447700900001',
    sms_opt_in: true,
    marketing_email_opt_in: true,
    expiry_date: '2026-10-10',
    won_at_label: 'the quiz',
    prize_label: 'Sunday roast for two',
    ...extra,
  }
}

async function run() {
  const { sendDueVoucherReminders } = await import('@/lib/vouchers/reminders')
  return sendDueVoucherReminders({ londonToday: '2026-10-03' })
}

function sentEmailText(): string {
  return String(sendEmail.mock.calls[0][0].text)
}

describe('voucher reminder booking requirement', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    sendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
    sendSMS.mockResolvedValue({ success: true, sid: 'sid-1' })
  })

  it('uses the flag the claim query returns, and asks for nothing more', async () => {
    const client = buildClient({ claimed: [claimRow({ requires_booking: true })] })

    await run()

    expect(client.voucherSelectIn).not.toHaveBeenCalled()
    expect(sentEmailText()).toContain('to book')
  })

  it('respects a false flag from the claim query', async () => {
    const client = buildClient({ claimed: [claimRow({ requires_booking: false })] })

    await run()

    expect(client.voucherSelectIn).not.toHaveBeenCalled()
    expect(sentEmailText()).toContain('show your voucher at the bar')
  })

  it('resolves the flag itself when the claim query does not carry it', async () => {
    const client = buildClient({
      claimed: [claimRow()],
      voucherRows: [
        {
          id: 'voucher-1',
          type_id: 'drink-one',
          voucher_batches: { type_definitions: {} },
          voucher_types: { requires_booking: false },
        },
      ],
    })

    await run()

    expect(client.voucherSelectIn).toHaveBeenCalledWith('id', ['voucher-1'])
    expect(sentEmailText()).toContain('show your voucher at the bar')
  })

  it('lets the batch snapshot override the live type, as redemption does', async () => {
    buildClient({
      claimed: [claimRow()],
      voucherRows: [
        {
          id: 'voucher-1',
          type_id: 'drink-one',
          voucher_batches: { type_definitions: { 'drink-one': { requires_booking: true } } },
          voucher_types: { requires_booking: false },
        },
      ],
    })

    await run()

    expect(sentEmailText()).toContain('to book')
  })

  it('assumes a booking is needed when the requirement cannot be read', async () => {
    // Safe direction: asking a walk-up holder to ring first is a small inconvenience, while
    // telling a booking-only holder to turn up is a guest we cannot serve.
    buildClient({ claimed: [claimRow()], voucherLookupError: true })

    await run()

    expect(sentEmailText()).toContain('to book')
  })

  it('assumes a booking is needed when the voucher row is missing', async () => {
    buildClient({ claimed: [claimRow()], voucherRows: [] })

    await run()

    expect(sentEmailText()).toContain('to book')
  })

  it('reminds an emailed voucher by email with its number, never by text', async () => {
    buildClient({
      claimed: [claimRow({ requires_booking: true, voucher_number: 'AN-2611-0042', won_at_label: 'Come back offer, touch 1' })],
      digitalVoucherIds: ['voucher-1'],
    })

    await run()

    expect(sendSMS).not.toHaveBeenCalled()
    expect(sentEmailText()).toContain('Your voucher number is AN-2611-0042.')
    expect(sentEmailText()).toContain('show this email at the bar')
    expect(sentEmailText()).not.toContain('Come back offer')
  })

  it('skips an emailed voucher whose address no longer works rather than texting', async () => {
    buildClient({
      claimed: [claimRow({ requires_booking: true, email: null })],
      digitalVoucherIds: ['voucher-1'],
    })

    const totals = await run()

    expect(sendSMS).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(totals.skipped).toBe(1)
  })

  it('sends nothing when it cannot tell which vouchers were emailed', async () => {
    buildClient({ claimed: [claimRow({ requires_booking: true })], digitalLookupError: true })

    await expect(run()).rejects.toThrow(/sent by email/)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(sendSMS).not.toHaveBeenCalled()
  })

  it('skips an emailed voucher when the guest has since unsubscribed', async () => {
    buildClient({
      claimed: [claimRow({ requires_booking: true })],
      digitalVoucherIds: ['voucher-1'],
      optedOutCustomerIds: ['customer-1'],
    })

    const totals = await run()

    expect(sendEmail).not.toHaveBeenCalled()
    expect(sendSMS).not.toHaveBeenCalled()
    expect(totals.skipped).toBe(1)
  })

  it('skips an emailed voucher when the address is on the do-not-contact list', async () => {
    buildClient({
      claimed: [claimRow({ requires_booking: true, email: ' Sam@Example.com ' })],
      digitalVoucherIds: ['voucher-1'],
      doNotContactEmails: ['sam@example.com'],
    })

    const totals = await run()

    expect(sendEmail).not.toHaveBeenCalled()
    expect(totals.skipped).toBe(1)
  })

  it.each(['customers', 'do_not_contact'] as const)(
    'sends nothing when the %s opt-out check cannot be read',
    async (failing) => {
      buildClient({
        claimed: [claimRow({ requires_booking: true })],
        digitalVoucherIds: ['voucher-1'],
        objectionLookupError: failing,
      })

      await expect(run()).rejects.toThrow(/opt-outs|do-not-contact/)
      expect(sendEmail).not.toHaveBeenCalled()
      expect(sendSMS).not.toHaveBeenCalled()
    }
  )

  it('still reminds a printed voucher holder who has unsubscribed from marketing', async () => {
    buildClient({
      claimed: [claimRow({ requires_booking: true })],
      optedOutCustomerIds: ['customer-1'],
    })

    const totals = await run()

    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(totals.sentEmail).toBe(1)
  })
})
