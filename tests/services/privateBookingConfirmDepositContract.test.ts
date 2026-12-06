import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createFakeSupabase } from '../helpers/fakeSupabase'

/**
 * Review BK-006, owner decision D25: every deposit request told the guest that paying the deposit
 * accepts the terms "set out in your contract", but Confirm deposit neither sent nor checked for a
 * contract, and four of the six upcoming confirmed hires had none. Confirm deposit now sends the
 * contract for signature, through the shared signing feature, in the same action.
 *
 * Owner decision, 5 December 2026: the contract and the deposit request are ONE email (the deposit
 * request, with the contract's signing links and PDFs inside it). Only if that email does not go does
 * the contract go in its own email, as it always did, so the guest is never left without it.
 */

const state = vi.hoisted(() => ({ db: null as any }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => state.db) }))
vi.mock('@/lib/messaging/flags', () => ({ isMessagingFlagOn: vi.fn(async () => false) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: vi.fn(async () => undefined) }))
vi.mock('@/lib/email/emailService', () => ({ sendEmail: vi.fn() }))
vi.mock('@/services/sms-queue', async () => {
  const actual = await vi.importActual<typeof import('@/services/sms-queue')>('@/services/sms-queue')
  return {
    shouldAutoSendPrivateBookingSms: actual.shouldAutoSendPrivateBookingSms,
    SmsQueueService: { queueAndSend: vi.fn() },
  }
})

import { sendEmail } from '@/lib/email/emailService'
import { SmsQueueService } from '@/services/sms-queue'
import { confirmDeposit, DepositConfirmationError } from '@/services/private-bookings/deposit-confirmation'
import { assertCleanText } from '../mocks/emailRenderChecks'

const mockedSendEmail = sendEmail as unknown as Mock
const mockedQueueAndSend = SmsQueueService.queueAndSend as unknown as Mock

// 10:00 in London on Friday 11 September 2026.
const NOW = new Date('2026-09-11T09:00:00.000Z')

function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'booking-1',
    status: 'draft',
    customer_id: 'customer-1',
    customer_first_name: 'Alex',
    customer_last_name: 'Smith',
    customer_name: 'Alex Smith',
    contact_phone: '+447700900123',
    contact_email: 'host@example.com',
    event_type: 'Birthday party',
    event_date: '2026-11-21',
    start_time: '19:00:00',
    end_time: '23:30:00',
    end_time_next_day: false,
    guest_count: 40,
    date_tbd: false,
    internal_notes: null,
    hold_expiry: null,
    deposit_amount: 250,
    deposit_paid_date: null,
    deposit_waived: false,
    deposit_confirmed_at: null,
    deposit_confirmed_by: null,
    paypal_deposit_order_id: null,
    balance_due_date: '2026-11-07',
    final_payment_date: null,
    setup_date: null,
    setup_time: null,
    contract_sent_at: null,
    contract_accepted_at: null,
    ...overrides,
  }
}

function seed(booking: Record<string, unknown>, customerEmail: string | null = null) {
  state.db = createFakeSupabase({
    private_bookings: [booking],
    customers: [{ id: 'customer-1', email: customerEmail, email_status: null, email_deactivated_at: null, mobile_number: '+447700900123' }],
    email_suppressions: [],
    notification_deliveries: [],
    notification_attempts: [],
    private_booking_audit: [],
  })
}

function row() {
  return state.db.tables.private_bookings[0]
}

/** Counts what the guest was sent, in order: the one combined email, or the contract on its own. */
type Pending = {
  sentTo: string
  contractVersion: number
  links: { contractUrl: string; foodAgreementUrl: string | null }
  attachments: Array<{ name: string; content: Buffer; contentType: string }>
  complete: Mock
  sendOwnEmail: Mock
  withdraw: Mock
}

// A real token is 43 base64url characters; anything else is not recognised as one.
const CONTRACT_TOKEN = 'c'.repeat(43)
const FOOD_TOKEN = 'f'.repeat(43)
const CONTRACT_URL = `https://management.example.com/sign/${CONTRACT_TOKEN}`
const FOOD_URL = `https://management.example.com/sign/${FOOD_TOKEN}`

/**
 * Stands in for startPrivateBookingContractSend: the signing requests exist and nothing has been
 * emailed. `complete` records the send and stamps the booking, as the real one does.
 */
function fakePending(order: string[], options: { food?: boolean; ownEmailFails?: boolean } = {}): Pending {
  const stamp = () => {
    row().contract_sent_at = NOW.toISOString()
  }
  return {
    sentTo: 'host@example.com',
    contractVersion: 1,
    links: { contractUrl: CONTRACT_URL, foodAgreementUrl: options.food ? FOOD_URL : null },
    attachments: [
      { name: 'The-Anchor-booking-contract-v1.pdf', content: Buffer.from('pdf'), contentType: 'application/pdf' },
      ...(options.food ? [{ name: 'The-Anchor-self-catering-agreement-v1.pdf', content: Buffer.from('pdf2'), contentType: 'application/pdf' }] : []),
    ],
    complete: vi.fn(async (to: string) => {
      order.push(`recorded as sent to ${to}`)
      stamp()
      return { version: 1 }
    }),
    sendOwnEmail: vi.fn(async () => {
      order.push('contract own email')
      if (options.ownEmailFails) throw new Error('Resend 500')
      stamp()
      return { version: 1 }
    }),
    withdraw: vi.fn(async () => undefined),
  }
}

/** A start function the test can watch: it returns the same pending contract each time. */
function startOf(pending: Pending, order: string[] = []) {
  return vi.fn(async (bookingId: string) => {
    order.push('signing requests made')
    expect(bookingId).toBe('booking-1')
    return pending as never
  })
}

describe('Confirm deposit sends the contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    mockedQueueAndSend.mockResolvedValue({ success: true, sent: true, queueId: 'queue-1' })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends ONE email: the deposit request with the contract inside it, and records the contract as sent to that address', async () => {
    seed(bookingRow())
    const order: string[] = []
    mockedSendEmail.mockImplementation(async () => {
      order.push('the one email')
      return { success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' }
    })
    const pending = fakePending(order)

    const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract: startOf(pending, order) })

    expect(order).toEqual(['signing requests made', 'the one email', 'recorded as sent to host@example.com'])
    expect(mockedSendEmail).toHaveBeenCalledTimes(1)
    expect(pending.sendOwnEmail).not.toHaveBeenCalled()
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'sent', channel: 'email', contract: 'sent' })
    expect(outcome.message).toBe(
      'Deposit confirmed at £250, due by 25 September 2026. The deposit request and the contract were emailed to the guest in one email.'
    )
    const email = mockedSendEmail.mock.calls[0][0]
    expect(email.subject).toBe('Your deposit for The Anchor: £250 by 25 September 2026')
    // Two clearly separate buttons: one pays, one signs.
    expect(email.html).toContain('Pay the deposit by PayPal')
    expect(email.html).toContain('Read and sign your contract')
    expect(email.html).toContain(`href="${CONTRACT_URL}"`)
    expect(email.text).toContain(`Read and sign your contract: ${CONTRACT_URL}`)
    expect(email.text).toContain("We've attached your contract: please read it and sign it online with the button below.")
    expect(email.text).not.toContain('food agreement')
    expect(email.text).toContain(
      'Paying the deposit confirms that you accept the booking terms and conditions set out in your contract, including the cancellation and refund policy.'
    )
    expect(email.attachments).toEqual([expect.objectContaining({ name: 'The-Anchor-booking-contract-v1.pdf', contentType: 'application/pdf' })])
    // The stored copy of the email must not hold a working signing link.
    expect(email.logRedactions).toEqual([CONTRACT_TOKEN])
    for (const part of [email.subject, email.html, email.text]) assertCleanText(part)
  })

  it('puts the food agreement link in the same email when there is one', async () => {
    seed(bookingRow())
    const order: string[] = []
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    const pending = fakePending(order, { food: true })

    await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract: startOf(pending, order) })

    expect(mockedSendEmail).toHaveBeenCalledTimes(1)
    const email = mockedSendEmail.mock.calls[0][0]
    expect(email.text).toContain(`Read and sign your contract: ${CONTRACT_URL}`)
    expect(email.text).toContain(`Read and sign the food agreement: ${FOOD_URL}`)
    expect(email.text).toContain(
      "We've attached your contract and the self-catering and outside food agreement that goes with it: please read each one and sign it online with its own button below."
    )
    expect(email.attachments.map((a: { name: string }) => a.name)).toEqual([
      'The-Anchor-booking-contract-v1.pdf',
      'The-Anchor-self-catering-agreement-v1.pdf',
    ])
    expect(email.logRedactions).toEqual([CONTRACT_TOKEN, FOOD_TOKEN])
  })

  it('falls back to the contract in its own email when the combined email fails, and the guest still gets the contract', async () => {
    seed(bookingRow())
    const order: string[] = []
    mockedSendEmail.mockImplementation(async () => {
      order.push('the one email')
      return { success: false, error: 'Resend 500' }
    })
    mockedQueueAndSend.mockImplementation(async () => {
      order.push('deposit request by text')
      return { success: true, sent: true, queueId: 'queue-1' }
    })
    const pending = fakePending(order)

    const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract: startOf(pending, order) })

    expect(order).toEqual(['signing requests made', 'the one email', 'deposit request by text', 'contract own email'])
    expect(pending.complete).not.toHaveBeenCalled()
    expect(pending.sendOwnEmail).toHaveBeenCalledTimes(1)
    expect(outcome).toMatchObject({ status: 'sent', channel: 'sms', contract: 'sent' })
    expect(outcome.message).toContain('The contract was emailed for signature.')
  })

  it('tells staff when the combined email failed and the contract could not be sent on its own either', async () => {
    seed(bookingRow())
    mockedSendEmail.mockResolvedValue({ success: false, error: 'Resend 500' })
    mockedQueueAndSend.mockResolvedValue({ success: true, sent: true, queueId: 'queue-1' })
    const pending = fakePending([], { ownEmailFails: true })

    const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract: startOf(pending) })

    expect(outcome).toMatchObject({ status: 'sent', channel: 'sms', contract: 'failed' })
    expect(outcome.message).toContain('The contract could not be sent (Resend 500): send it from the Signatures panel.')
  })

  it('confirms nothing and sends nothing else when the contract cannot be sent', async () => {
    seed(bookingRow())
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    const startContract = vi.fn(async () => {
      throw new Error('Add the customer\'s name before sending the contract.')
    })

    await expect(
      confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract })
    ).rejects.toThrow(
      new DepositConfirmationError(
        "The contract could not be sent (Add the customer's name before sending the contract.), so the deposit was not confirmed and no deposit request was sent. Fix that, then confirm the deposit again."
      )
    )
    expect(row().deposit_confirmed_at).toBeNull()
    expect(mockedSendEmail).not.toHaveBeenCalled()
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
  })

  it('generates the contract from the amount being confirmed, not the one stored before', async () => {
    seed(bookingRow({ deposit_amount: 250 }))
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    const amountsSeen: number[] = []
    const pending = fakePending([])
    const startContract = vi.fn(async (bookingId: string) => {
      amountsSeen.push(Number(state.db.tables.private_bookings.find((candidate: any) => candidate.id === bookingId).deposit_amount))
      return pending as never
    })

    const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 100, confirmedBy: 'user-1', now: NOW, startContract })

    expect(amountsSeen).toEqual([100])
    expect(outcome).toMatchObject({ status: 'sent', contract: 'sent' })
  })

  it('sends one contract when two people confirm the same booking at once', async () => {
    seed(bookingRow())
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    const startContract = startOf(fakePending([]))

    const outcomes = await Promise.all([
      confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract }),
      confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-2', now: NOW, startContract }),
    ])

    expect(startContract).toHaveBeenCalledTimes(1)
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['already_confirmed', 'sent'])
    expect(mockedSendEmail).toHaveBeenCalledTimes(1)
  })

  it('says so when the contract fails and the booking cannot be put back', async () => {
    seed(bookingRow())
    const startContract = vi.fn(async () => {
      // Someone else changed the confirmation meanwhile, so the undo no longer matches.
      row().deposit_confirmed_at = '2026-09-11T09:00:05.000Z'
      throw new Error('signing service unavailable')
    })

    const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract })

    expect(outcome).toMatchObject({ status: 'not_sent', restored: false, contract: 'failed' })
    expect(outcome.message).toContain('could not be put back to "deposit to be confirmed"')
    expect(mockedSendEmail).not.toHaveBeenCalled()
    expect(mockedQueueAndSend).not.toHaveBeenCalled()
  })

  it('is refused for someone who cannot send contracts, before anything happens', async () => {
    seed(bookingRow())
    const startContract = vi.fn()

    await expect(
      confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract, canSendContract: false })
    ).rejects.toThrow('Confirming the deposit also sends the contract, and you do not have permission to send contracts')
    expect(startContract).not.toHaveBeenCalled()
    expect(row().deposit_confirmed_at).toBeNull()
  })

  it('does not send it again when it has already been sent or accepted', async () => {
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    for (const contract of [{ contract_sent_at: '2026-09-01T10:00:00.000Z' }, { contract_accepted_at: '2026-09-02T11:00:00.000Z' }]) {
      seed(bookingRow(contract))
      const startContract = vi.fn()

      const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract })

      expect(startContract).not.toHaveBeenCalled()
      expect(outcome).toMatchObject({ status: 'sent', contract: 'already_sent' })
    }
  })

  it('with no contact email: confirms the deposit, and tells staff the contract still has to go', async () => {
    seed(bookingRow({ contact_email: null }), 'alex@example.com')
    mockedSendEmail.mockResolvedValue({ success: true, messageId: 'resend-1', emailMessageId: 'email-row-1' })
    const startContract = vi.fn()

    const outcome = await confirmDeposit({ bookingId: 'booking-1', amount: 250, confirmedBy: 'user-1', now: NOW, startContract })

    expect(startContract).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ status: 'sent', contract: 'not_sent_no_email' })
    expect(outcome.message).toContain(
      'No contract was sent: the booking has no contact email address. Add one and send the contract from the Signatures panel, or record that the customer accepted it another way. The booking cannot be confirmed until then.'
    )
    // The deposit request went to the customer's own address, and with no contract it points to
    // the standard terms instead.
    const email = mockedSendEmail.mock.calls[0][0]
    expect(email.to).toBe('alex@example.com')
    expect(email.text).toContain(
      "Paying the deposit confirms that you accept our standard booking terms and conditions, including the cancellation and refund policy. Just ask us if you'd like a copy before you pay."
    )
    expect(email.text).not.toContain('your contract')
  })
})
