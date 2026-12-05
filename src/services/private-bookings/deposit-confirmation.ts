import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import { toLocalIsoDate } from '@/lib/dateUtils'
import { formatPrivateBookingAmount } from '@/lib/private-bookings/messages'
import { sendPrivateBookingMessage } from '@/lib/private-bookings/messenger'
import {
  PRIVATE_BOOKING_MESSAGE_COLUMNS,
  formatPrivateBookingSmsDate,
  renderPrivateBookingMessage,
  type CatalogueBooking,
} from '@/lib/private-bookings/message-catalogue'
import { privateBookingPortalLink } from '@/lib/private-bookings/portal-link'
import { resolveConfirmationHoldExpiry } from '@/lib/private-bookings/deposit-confirmation'
import { contractSentOrAccepted } from './readiness'
import type { PendingContractSend } from './contract-send'

type AdminClient = ReturnType<typeof createAdminClient>
type ConfirmationBooking = CatalogueBooking & { deposit_confirmed_at: string | null }

/**
 * What Confirm deposit did about the contract (owner decision D25, review BK-006):
 * - sent: it was emailed for signature in this action, before the deposit request;
 * - already_sent: it had already been sent, or accepted, so nothing more went;
 * - not_sent_no_email: the booking has no contact email address, so it could not be emailed.
 */
export type ContractStep = 'sent' | 'already_sent' | 'not_sent_no_email' | 'failed'

const CONTRACT_SENT_SENTENCE = 'The contract was emailed for signature.'
const NO_EMAIL_FOR_CONTRACT =
  'No contract was sent: the booking has no contact email address. Add one and send the contract from the Signatures panel, or record that the customer accepted it another way. The booking cannot be confirmed until then.'

const CONFIRMATION_COLUMNS = `${PRIVATE_BOOKING_MESSAGE_COLUMNS}, deposit_confirmed_at`

/**
 * What Confirm deposit did, in words staff can act on.
 * - sent: the deposit is confirmed and the request reached the guest by the channel named.
 * - already_confirmed: someone (or a double click) got there first; nothing more was sent.
 * - not_sent: nothing reached the guest. The booking is put back to "deposit to be confirmed"
 *   (restored) so staff can fix the contact details and confirm again.
 */
export type ConfirmDepositOutcome =
  | {
      status: 'sent'
      channel: 'email' | 'sms'
      amount: number
      holdExpiry: string | null
      emailError: string | null
      contract: ContractStep
      message: string
    }
  | { status: 'already_confirmed'; message: string; contract?: ContractStep }
  | { status: 'not_sent'; reason: string; restored: boolean; contract: ContractStep; message: string }

/** Stops a confirmation before anything has changed or been sent. The message is for staff. */
export class DepositConfirmationError extends Error {}

const ALREADY_CONFIRMED: ConfirmDepositOutcome = {
  status: 'already_confirmed',
  message: 'The deposit was already confirmed, so nothing more was sent.',
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function isMissingColumn(error: { code?: string | null; message?: string | null } | null): boolean {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`.toLowerCase()
  return text.includes('deposit_confirmed') && (text.includes('column') || text.includes('42703') || text.includes('pgrst204'))
}

async function loadBooking(db: AdminClient, bookingId: string): Promise<ConfirmationBooking> {
  const { data, error } = await (db.from('private_bookings') as any)
    .select(CONFIRMATION_COLUMNS)
    .eq('id', bookingId)
    .maybeSingle()

  if (error) {
    logger.error('Confirm deposit: booking could not be loaded', {
      metadata: { bookingId, code: error.code ?? null, message: error.message ?? null },
    })
    throw new DepositConfirmationError(
      isMissingColumn(error)
        ? 'Deposit confirmation needs a database change that has not been applied yet, so nothing was sent.'
        : 'The booking could not be loaded, so nothing was sent. Please try again.'
    )
  }
  if (!data) throw new DepositConfirmationError('Booking not found')
  return data as ConfirmationBooking
}

/** Which channel reached the guest, from the messenger's answer. */
function reachedChannel(result: Record<string, unknown>): 'email' | 'sms' | null {
  if (result.channel === 'email' || result.channel === 'sms') return result.channel
  // The messenger names the channel whenever it tried an email. With no usable address it hands
  // back the text queue's own answer, which has no channel.
  if (result.channel === null || result.requiresApproval === true) return null
  return result.sent === true || result.suppressed === true ? 'sms' : null
}

function failureReason(result: Record<string, unknown>): string {
  const emailError = typeof result.emailError === 'string' ? result.emailError : null
  const smsError = typeof result.error === 'string' ? result.error : null
  const noNumber = smsError === 'No phone number available for SMS'

  if (emailError) {
    if (noNumber) return `the email failed (${emailError}) and there is no mobile number to text`
    return smsError ? `the email failed (${emailError}) and the text failed too (${smsError})` : `the email failed (${emailError})`
  }
  if (noNumber) return 'the guest has no usable email address and no mobile number'
  if (result.requiresApproval === true) return 'the text is waiting for approval'
  return smsError ? `the guest has no usable email address and the text failed (${smsError})` : 'the message could not be sent'
}

function describeDeadline(holdExpiry: string | null): string {
  return holdExpiry ? `, due by ${formatPrivateBookingSmsDate(holdExpiry)}` : ''
}

async function writeTimelineRow(
  db: AdminClient,
  row: {
    bookingId: string
    action: 'deposit_confirmed' | 'deposit_confirmation_failed'
    previousAmount: number
    amount: number
    description: string
    metadata: Record<string, unknown>
    performedBy: string
  }
): Promise<void> {
  try {
    const { error } = await (db.from('private_booking_audit') as any).insert({
      booking_id: row.bookingId,
      action: row.action,
      field_name: 'deposit_amount',
      // Old and new only when the amount moved, so the timeline shows the change; otherwise the
      // description says what happened.
      old_value: row.previousAmount !== row.amount ? String(row.previousAmount) : null,
      new_value: row.previousAmount !== row.amount ? String(row.amount) : null,
      metadata: { description: row.description, ...row.metadata },
      performed_by: row.performedBy,
    })
    if (error) {
      logger.error('Confirm deposit: timeline row not written', {
        metadata: { bookingId: row.bookingId, action: row.action, code: error.code ?? null, message: error.message ?? null },
      })
    }
  } catch (error) {
    logger.error('Confirm deposit: timeline row not written', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId: row.bookingId, action: row.action },
    })
  }
}

/**
 * Puts the booking back exactly as it was before this confirmation, and only if the confirmation
 * is still this one. Returns false if that could not be done.
 */
async function restoreUnconfirmed(db: AdminClient, before: ConfirmationBooking, confirmedAt: string): Promise<boolean> {
  try {
    const { data, error } = await (db.from('private_bookings') as any)
      .update({
        deposit_confirmed_at: null,
        deposit_confirmed_by: null,
        deposit_amount: before.deposit_amount,
        hold_expiry: before.hold_expiry,
        updated_at: new Date().toISOString(),
      })
      .eq('id', before.id)
      .eq('deposit_confirmed_at', confirmedAt)
      .select('id')
      .maybeSingle()
    if (error || !data) {
      logger.error('Confirm deposit: the booking could not be put back to deposit to be confirmed', {
        metadata: { bookingId: before.id, code: error?.code ?? null, message: error?.message ?? null },
      })
      return false
    }
    return true
  } catch (error) {
    logger.error('Confirm deposit: the booking could not be put back to deposit to be confirmed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId: before.id },
    })
    return false
  }
}

/**
 * Confirm deposit (owner decision, 11 September 2026).
 *
 * Records the confirmed amount, who confirmed it and when, sets the hold expiry
 * (resolveConfirmationHoldExpiry: a future hold is kept, otherwise the creation rule), makes the
 * contract's signing requests when it has not been sent or accepted yet (owner decision D25, review
 * BK-006), and sends the guest one deposit request through the private booking messenger, with the
 * contract's signing links inside it (owner decision, 5 December 2026: one email, not two). If that
 * email does not go, the contract goes in its own email, as it always did:
 * by email when the booking has a usable address (its contact email, then the customer's),
 * otherwise by text, and by text if the email fails. The email says the deposit can be paid in cash at the bar or by PayPal, with
 * the link to the guest's booking page where one button pays it.
 *
 * One send per confirmation: the booking is claimed with a conditional update that only succeeds
 * while it is still unconfirmed, so a double click or a second member of staff gets
 * already_confirmed and sends nothing. If nothing reaches the guest, the claim is undone so the
 * deposit shows as still to be confirmed, and staff are told why.
 *
 * Throws DepositConfirmationError when it cannot start; nothing has changed then.
 */
export async function confirmDeposit(input: {
  bookingId: string
  amount: number
  confirmedBy: string
  now?: Date
  client?: AdminClient
  /**
   * May this person send contracts (generate_contracts or manage)? Confirming the deposit sends the
   * contract when it has not gone yet, so without it nothing is confirmed. Defaults to true; the
   * calling action checks it.
   */
  canSendContract?: boolean
  /**
   * Creates the contract's signing requests without emailing them (see PendingContractSend).
   * Defaults to the shared signing feature; tests pass a fake.
   */
  startContract?: (bookingId: string) => Promise<PendingContractSend>
}): Promise<ConfirmDepositOutcome> {
  const db = input.client ?? createAdminClient()
  const now = input.now ?? new Date()

  const booking = await loadBooking(db, input.bookingId)
  if (booking.deposit_confirmed_at) return ALREADY_CONFIRMED
  if (booking.status !== 'draft' && booking.status !== 'confirmed') {
    throw new DepositConfirmationError('Only a draft or confirmed booking can have its deposit confirmed.')
  }
  if (booking.deposit_paid_date) throw new DepositConfirmationError('The deposit has already been paid.')
  if (booking.deposit_waived === true) {
    throw new DepositConfirmationError('The deposit has been waived, so there is nothing to confirm.')
  }

  const amount = roundMoney(input.amount)
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new DepositConfirmationError('Enter a deposit amount greater than £0. To waive the deposit, set it to £0 with a waiver instead.')
  }

  const holdExpiry = resolveConfirmationHoldExpiry(booking, now)
  // A hold on the event day itself now runs to the end of that day (BK-110), so the event date is
  // checked as well: a deposit is never first asked for on the day of the event, or after it.
  const eventIso = booking.event_date ? String(booking.event_date).slice(0, 10) : null
  const eventIsTodayOrPast = Boolean(eventIso && eventIso <= toLocalIsoDate(now))
  if (holdExpiry && (eventIsTodayOrPast || Date.parse(holdExpiry) <= now.getTime())) {
    throw new DepositConfirmationError('The deposit deadline would already have passed because the event is today or has passed. Check the event date first.')
  }

  // Short, and ending 30 days after the event (BK-172, BK-204).
  const paymentLink = await privateBookingPortalLink(booking)
  if (!paymentLink) {
    throw new DepositConfirmationError('The PayPal link could not be made (the app URL is not an http or https address), so nothing was confirmed or sent.')
  }

  // Built once before anything changes, so a booking whose request cannot be built is never marked
  // confirmed. The send below builds it again from the confirmed row, which is what a bounce reads.
  if (!renderPrivateBookingMessage('deposit_request', { booking: { ...booking, deposit_amount: amount, hold_expiry: holdExpiry }, now, paymentLink })) {
    throw new DepositConfirmationError('The deposit request could not be written for this booking, so nothing was sent.')
  }

  // Owner decision D25 (review BK-006): the contract goes in the same action, through the shared
  // signing feature, and before the deposit request, so the request can truthfully say that paying
  // accepts the terms set out in the contract. Every deposit request said so, and most guests had
  // never been sent one. A booking with no email address cannot be emailed a contract: the deposit
  // is still confirmed, and staff are told the contract must be sent or recorded another way.
  const needsContract = !contractSentOrAccepted(booking) && Boolean(booking.contact_email?.trim())
  if (needsContract && input.canSendContract === false) {
    throw new DepositConfirmationError(
      'Confirming the deposit also sends the contract, and you do not have permission to send contracts, so nothing was confirmed or sent. Ask a manager to confirm it.'
    )
  }

  // The booking is claimed BEFORE the contract goes, for two reasons. The contract is generated from
  // the stored booking, so it must already hold the amount being confirmed (a reduced deposit would
  // otherwise go out as the old figure in the contract, then the new one in the request). And a
  // second member of staff confirming at the same moment must get already_confirmed before sending
  // anything: each send makes a new signing request and voids the earlier one, so two sends would
  // leave the guest a dead signing link.
  const previousAmount = roundMoney(Number(booking.deposit_amount ?? 0))
  const confirmedAt = now.toISOString()
  const { data: claimed, error: claimError } = await (db.from('private_bookings') as any)
    .update({
      deposit_confirmed_at: confirmedAt,
      deposit_confirmed_by: input.confirmedBy,
      deposit_amount: amount,
      hold_expiry: holdExpiry,
      // A PayPal order made for a different amount must not be reused (as updateDepositAmount does).
      ...(previousAmount !== amount ? { paypal_deposit_order_id: null } : {}),
      updated_at: confirmedAt,
    })
    .eq('id', booking.id)
    .is('deposit_confirmed_at', null)
    .is('deposit_paid_date', null)
    .in('status', ['draft', 'confirmed'])
    .select(CONFIRMATION_COLUMNS)
    .maybeSingle()

  if (claimError) {
    logger.error('Confirm deposit: the confirmation could not be saved', {
      metadata: { bookingId: booking.id, code: claimError.code ?? null, message: claimError.message ?? null },
    })
    throw new DepositConfirmationError(`The deposit could not be confirmed (${claimError.message ?? 'database error'}), so nothing was sent.`)
  }
  if (!claimed) {
    const latest = await loadBooking(db, booking.id)
    if (latest.deposit_confirmed_at) return ALREADY_CONFIRMED
    throw new DepositConfirmationError('The booking changed while you were confirming it, so nothing was sent. Refresh the page and try again.')
  }

  let contract: ContractStep = contractSentOrAccepted(booking) ? 'already_sent' : 'not_sent_no_email'
  // The contract's signing requests, made but not yet emailed: its links travel inside the deposit
  // request, so the guest gets one email about the deposit, not a contract and a request in the same
  // minute (owner decision, 5 December 2026). Created before the request is built, so the request can
  // truthfully say paying accepts the terms set out in the contract.
  let pending: PendingContractSend | null = null
  if (needsContract) {
    const startContract = input.startContract ?? (async (bookingId: string) => {
      const { startPrivateBookingContractSend } = await import('./contract-send')
      return startPrivateBookingContractSend({ bookingId, userId: input.confirmedBy, via: 'confirm_deposit' })
    })
    try {
      pending = await startContract(booking.id)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.error('Confirm deposit: the contract could not be sent', {
        error: error instanceof Error ? error : new Error(reason),
        metadata: { bookingId: booking.id },
      })
      if (await restoreUnconfirmed(db, booking, confirmedAt)) {
        throw new DepositConfirmationError(
          `The contract could not be sent (${reason}), so the deposit was not confirmed and no deposit request was sent. Fix that, then confirm the deposit again.`
        )
      }
      const staffMessage =
        `The contract could not be sent (${reason}), and the booking could not be put back to "deposit to be confirmed", ` +
        'so it now shows the deposit as confirmed with no deposit request sent. Send the contract from the Signatures panel, then contact the guest about the deposit.'
      await writeTimelineRow(db, {
        bookingId: booking.id,
        action: 'deposit_confirmation_failed',
        previousAmount,
        amount,
        description: staffMessage,
        metadata: { reason: `contract not sent: ${reason}`, restored: false, contract: 'failed' },
        performedBy: input.confirmedBy,
      })
      return { status: 'not_sent', reason: `the contract could not be sent (${reason})`, restored: false, contract: 'failed', message: staffMessage }
    }
  }

  const confirmed = claimed as ConfirmationBooking
  // The request that carries the contract says so (and that paying accepts it), which the claimed
  // row, read before the contract existed, does not know yet.
  const renderBooking: ConfirmationBooking = pending ? { ...confirmed, contract_sent_at: confirmedAt } : confirmed
  let message: ReturnType<typeof renderPrivateBookingMessage> = null
  try {
    message = renderPrivateBookingMessage('deposit_request', {
      booking: renderBooking,
      now,
      paymentLink,
      ...(pending
        ? {
            contractEmail: {
              signingUrl: pending.links.contractUrl,
              foodAgreementSigningUrl: pending.links.foodAgreementUrl,
              attachments: pending.attachments,
            },
          }
        : {}),
    })
  } catch (error) {
    logger.error('Confirm deposit: the deposit request could not be built', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId: confirmed.id },
    })
  }
  let result: Record<string, unknown>
  if (!message) {
    result = { error: 'the deposit request could not be written' }
  } else {
    try {
      result = (await sendPrivateBookingMessage({
        sms: {
          booking_id: confirmed.id,
          trigger_type: 'deposit_request',
          template_key: message.templateKey,
          message_body: message.smsBody,
          customer_phone: confirmed.contact_phone,
          customer_name: confirmed.customer_name || [confirmed.customer_first_name, confirmed.customer_last_name].filter(Boolean).join(' '),
          customer_id: confirmed.customer_id ?? undefined,
          created_by: input.confirmedBy,
          priority: 1,
          metadata: {
            template: message.templateKey,
            deposit_amount: amount,
            hold_expiry_date: holdExpiry ? holdExpiry.slice(0, 10) : null,
            deposit_confirmed_at: confirmedAt,
          },
        },
        booking: confirmed,
        email: message.email,
        // One email per confirmation: a later confirmation (after one that reached nobody was
        // undone) is a new request.
        windowKey: `confirmed-${confirmedAt}`,
        facts: message.facts,
      })) as unknown as Record<string, unknown>
    } catch (error) {
      logger.error('Confirm deposit: sending the deposit request threw', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { bookingId: confirmed.id },
      })
      result = { error: error instanceof Error ? error.message : String(error) }
    }
  }

  // What became of the contract. If the one email carrying the deposit request and the contract
  // went, the signing requests are recorded as sent now, to the address it went to. If it did not
  // (the request went by text, or reached nobody), the contract goes in its own email, as it always
  // has, so the guest is never left without it.
  let combinedEmail = false
  let contractWarning = ''
  if (pending) {
    const emailTo = result.channel === 'email' && typeof result.emailTo === 'string' ? result.emailTo : null
    if (emailTo) {
      combinedEmail = true
      contract = 'sent'
      try {
        await pending.complete(emailTo)
      } catch (error) {
        // The guest has the contract. What failed is the record of it, so staff are told to check.
        logger.error('Confirm deposit: the contract email went but recording it failed', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { bookingId: confirmed.id },
        })
        contractWarning = ' The contract went in that email, but recording it failed: check the Signatures panel.'
      }
    } else {
      try {
        await pending.sendOwnEmail()
        contract = 'sent'
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        logger.error('Confirm deposit: the contract could not be sent', {
          error: error instanceof Error ? error : new Error(reason),
          metadata: { bookingId: confirmed.id },
        })
        contract = 'failed'
        contractWarning = ` The contract could not be sent (${reason}): send it from the Signatures panel.`
      }
    }
  }
  const contractPrefix = contract === 'sent' && !combinedEmail ? `${CONTRACT_SENT_SENTENCE} ` : ''
  const contractSuffix = contract === 'not_sent_no_email' ? ` ${NO_EMAIL_FOR_CONTRACT}` : ''

  const channel = reachedChannel(result)
  const emailError = typeof result.emailError === 'string' ? result.emailError : null
  const deadline = describeDeadline(holdExpiry)

  if (channel) {
    const how =
      channel === 'email'
        ? combinedEmail
          ? 'The deposit request and the contract were emailed to the guest in one email.'
          : 'The deposit request was emailed to the guest.'
        : emailError
          ? `The email failed (${emailError}), so the deposit request was sent by text instead.`
          : 'The guest has no usable email address, so the deposit request was sent by text.'
    const staffMessage = `Deposit confirmed at ${formatPrivateBookingAmount(amount)}${deadline}. ${contractPrefix}${how}${contractWarning}${contractSuffix}`
    await writeTimelineRow(db, {
      bookingId: confirmed.id,
      action: 'deposit_confirmed',
      previousAmount,
      amount,
      description: staffMessage,
      metadata: { channel, email_error: emailError, hold_expiry: holdExpiry, confirmed_at: confirmedAt, contract },
      performedBy: input.confirmedBy,
    })
    return { status: 'sent', channel, amount, holdExpiry, emailError, contract, message: staffMessage }
  }

  const reason = failureReason(result)
  const restored = await restoreUnconfirmed(db, booking, confirmedAt)
  const staffMessage = contract === 'sent'
    ? restored
      ? `${CONTRACT_SENT_SENTENCE} The deposit request was not sent: ${reason}. The deposit is still to be confirmed. Check the guest's email address and mobile number, then confirm again.`
      : `${CONTRACT_SENT_SENTENCE} The deposit request did not reach the guest: ${reason}. The booking could not be put back to "deposit to be confirmed", so it now shows the deposit as confirmed. Contact the guest yourself.`
    : restored
      ? `Nothing was sent: ${reason}. The deposit is still to be confirmed. Check the guest's email address and mobile number, then confirm again.${contractWarning}`
      : `Nothing reached the guest: ${reason}. The booking could not be put back to "deposit to be confirmed", so it now shows the deposit as confirmed. Contact the guest yourself.${contractWarning}`
  await writeTimelineRow(db, {
    bookingId: confirmed.id,
    action: 'deposit_confirmation_failed',
    previousAmount,
    amount,
    description: staffMessage,
    metadata: { reason, restored, contract, email_error: emailError, sms_error: typeof result.error === 'string' ? result.error : null },
    performedBy: input.confirmedBy,
  })
  return { status: 'not_sent', reason, restored, contract, message: staffMessage }
}
