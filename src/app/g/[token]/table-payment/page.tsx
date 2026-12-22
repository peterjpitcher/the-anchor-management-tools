import { createAdminClient } from '@/lib/supabase/admin'
import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { headers } from 'next/headers'
import { checkGuestTokenThrottle } from '@/lib/guest/token-throttle'
import { formatGuestGreeting, getCustomerFirstNameById } from '@/lib/guest/names'
import { getTablePaymentPreviewByRawToken, loadChristmasFoodDeadline } from '@/lib/table-bookings/bookings'
import { isChristmasBookingType, isChristmasFoodDeadlinePassed } from '@/lib/table-bookings/christmas'
import { formatBookingMomentForEmail } from '@/lib/table-bookings/guest-emails'
import { tablePaymentBlockedReasonMessage } from '@/lib/table-bookings/table-payment-blocked-reason'
import { GuestBlockedState, GuestShell } from '@/components/features/guest'
import { GuestBadge } from '@/components/features/guest/GuestBadge'
import { GuestButton } from '@/components/features/guest/GuestButton'
import { GuestCard } from '@/components/features/guest/GuestCard'
import { GuestIntro } from '@/components/features/guest/GuestIntro'
import { GuestStatusMark } from '@/components/features/guest/GuestStatusMark'
import { GUEST_MESSAGE_CLASS, GUEST_MUTED_CLASS } from '@/components/features/guest/styles'
import { GUEST_CONTACT } from '@/lib/guest-contact'
import { ensureTableDepositOrder } from '@/lib/table-bookings/deposit-order'
import { TablePaymentClient, type TablePaymentCaptureResult } from './TablePaymentClient'
import { TablePaymentSuccessPanel, type TablePaymentSuccessDetails } from './TablePaymentSuccessPanel'
import { captureTableDeposit, type CaptureTableDepositResult } from '@/lib/table-bookings/capture-deposit'
import { redactPii } from '@/lib/cron/alerting'
import { describePayPalError } from '@/lib/paypal-error-detail'
import {
  afterDepositPayResponse,
  recordDepositPayStep,
  reportDepositCaptureOutcome,
  reportDepositPayLinkBlocked,
  reportDepositPaySetupFailed,
} from '@/lib/table-bookings/deposit-pay-steps'
import { payPalDepositCaptureBlockMessage } from '@/lib/table-bookings/paypal-deposit'

type TablePaymentPageProps = {
  params: Promise<{ token: string }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

// Static and non-personal on purpose: no token, customer name or booking reference may reach
// a browser title or history entry. These routes are noindex via the X-Robots-Tag header.
export const metadata = { title: 'Pay your deposit - The Anchor' }

export const dynamic = 'force-dynamic'

function getSingleValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0]
  }
  return value
}

/** Where both the blocked and success screens send a guest who wants to start again. */
const BOOK_TABLE_URL = `${GUEST_CONTACT.website}/book-table`

/**
 * Every unavailable, expired and rate-limited screen on this route.
 *
 * This is the shared blocked pattern the other guest routes reuse: one
 * `GuestBlockedState`, a route-specific kicker, heading and lead, the mapped
 * reason string verbatim as the alert title, a `tel:` primary and a way back.
 * Only the four text values change per route.
 */
function BlockedScreen({ reason }: { reason: string | undefined }): React.JSX.Element {
  return (
    <GuestShell>
      <GuestBlockedState
        kicker="Table booking"
        heading="Payment link unavailable"
        lead={formatGuestGreeting(null, 'we could not open your payment link.')}
        reason={tablePaymentBlockedReasonMessage(reason)}
        primaryAction={{
          label: `Call ${GUEST_CONTACT.phoneDisplay}`,
          href: GUEST_CONTACT.telHref,
        }}
        secondaryAction={{ label: 'Back to book a table', href: BOOK_TABLE_URL }}
      />
    </GuestShell>
  )
}

/**
 * PayPal order setup failed. Distinct from `BlockedScreen`: the link itself is
 * fine, so there is no blocked reason to name, and the guest is asked to call.
 */
function PaymentSetupFailedScreen({ lead }: { lead: string }): React.JSX.Element {
  return (
    <GuestShell>
      <GuestBlockedState
        kicker="Table booking"
        heading="Payment unavailable"
        lead={lead}
        primaryAction={{
          label: `Call ${GUEST_CONTACT.phoneDisplay}`,
          href: GUEST_CONTACT.telHref,
        }}
      />
    </GuestShell>
  )
}

/**
 * PayPal has taken the guest's payment on the stored order, but it has not been checked against
 * the booking and recorded yet. Never says the booking is confirmed: the check can still refuse
 * the payment, and a person then sorts it out with the guest.
 */
function PaymentBeingCheckedPanel({ guestFirstName }: { guestFirstName: string | null }): React.JSX.Element {
  return (
    <>
      <GuestIntro
        kicker="Table booking"
        title="Payment received"
        lead={formatGuestGreeting(guestFirstName, "we've received your payment from PayPal.")}
      />
      <GuestCard variant="accent">
        <div className="flex flex-col gap-guest-md">
          <div className="flex items-center gap-3">
            <GuestStatusMark tone="notice" />
            <GuestBadge tone="outstanding">Being checked</GuestBadge>
          </div>
          <p className={GUEST_MESSAGE_CLASS}>
            We&apos;re just checking your payment against your booking. You don&apos;t need to pay again.
            We&apos;ll send your confirmation once it&apos;s done.
          </p>
          <p className={GUEST_MUTED_CLASS}>
            If your confirmation doesn&apos;t arrive, call {GUEST_CONTACT.phoneDisplay} and we&apos;ll sort it out.
          </p>
        </div>
      </GuestCard>
      <GuestButton as="a" href={GUEST_CONTACT.telHref} variant="outline" fullWidth>
        {`Call ${GUEST_CONTACT.phoneDisplay}`}
      </GuestButton>
    </>
  )
}

/** What the guest reads when the deposit capture stops, for each reason it can stop. */
function guestCaptureMessage(result: Exclude<CaptureTableDepositResult, { ok: true }>): string {
  switch (result.code) {
    case 'BOOKING_NOT_FOUND':
      return 'Booking could not be verified. Please contact us.'
    case 'ORDER_MISMATCH':
      return 'Payment verification failed. Please contact us.'
    case 'NOT_PAYABLE':
      return payPalDepositCaptureBlockMessage(result.blockReason)
    case 'PAYPAL_ORDER_LOOKUP_FAILED':
      return 'We could not reach PayPal to check your payment. Please try again.'
    case 'AMOUNT_MISMATCH':
      return 'Payment amount no longer matches this booking. Please refresh the page.'
    case 'CAPTURE_PENDING':
      return 'PayPal is still processing this payment. Please contact us; do not retry.'
    case 'CAPTURE_DECLINED':
      return 'PayPal did not take this payment. Please contact us.'
    case 'CAPTURE_BOOKING_MISMATCH':
      return 'Payment verification failed. Please contact us; do not retry.'
    case 'CAPTURED_AMOUNT_UNVERIFIED':
      return 'Payment captured but amount could not be verified. Please contact us; do not retry.'
    case 'CAPTURED_AMOUNT_MISMATCH':
      return 'Payment captured but amount did not match the booking. Please contact us; do not retry.'
    case 'CAPTURED_BOOKING_UPDATE_FAILED':
      return 'Payment captured but booking update failed. Our team has been notified.'
    case 'CAPTURE_FAILED':
    default:
      return 'Payment capture failed. Please call us to confirm.'
  }
}

export default async function TablePaymentPage({ params, searchParams }: TablePaymentPageProps) {
  const { token } = await params
  const resolvedSearchParams = searchParams ? await searchParams : {}
  const state = getSingleValue(resolvedSearchParams.state)
  const reason = getSingleValue(resolvedSearchParams.reason)

  // Every step this page reaches is recorded against the booking (owner decision,
  // 22 November 2026), after the response has gone, so none of it holds the guest up.
  const headerValues = await headers()

  if (state === 'blocked') {
    reportDepositPayLinkBlocked({
      rawToken: token,
      reason,
      decidedBy: 'redirect',
      record: true,
      throttleHeaders: headerValues,
    })
    return <BlockedScreen reason={reason} />
  }

  const throttle = await checkGuestTokenThrottle({
    headers: headerValues,
    rawToken: token,
    scope: 'guest_table_payment_view',
    maxAttempts: 60,
  })

  if (!throttle.allowed) {
    // Logged only: a rate limit is the wrong moment to add more database work.
    reportDepositPayLinkBlocked({ rawToken: token, reason: 'rate_limited', decidedBy: 'rate_limit', record: false })
    return <BlockedScreen reason="rate_limited" />
  }

  const supabase = createAdminClient()
  const preview = await getTablePaymentPreviewByRawToken(supabase, token)

  if (preview.state !== 'ready') {
    reportDepositPayLinkBlocked({ rawToken: token, reason: preview.reason, decidedBy: 'link_check', record: true })
    return <BlockedScreen reason={preview.reason} />
  }

  // preview.state === 'ready' from here: all fields are available
  const guestFirstName = await getCustomerFirstNameById(supabase, preview.customerId)
  const { data: booking } = await supabase
    .from('table_bookings')
    .select('payment_status, paypal_deposit_order_id, is_outside_seating, booking_period_id, contact_email')
    .eq('id', preview.tableBookingId)
    .single()

  const stepBooking = { tableBookingId: preview.tableBookingId, customerId: preview.customerId }
  const alreadyPaid = booking?.payment_status === 'completed'
  afterDepositPayResponse(() =>
    recordDepositPayStep(supabase, {
      ...stepBooking,
      step: 'page_viewed',
      detail: { alreadyPaid, returnedCancelled: state === 'cancelled' },
    }),
  )

  const isOutsideSeating = Boolean(booking?.is_outside_seating)
  const isChristmas = isChristmasBookingType(preview.bookingType)

  // A Christmas organiser is told the deadline for everyone's food on the success screen (spec
  // section 2 step 2), worded in London time here. Left out when the period cannot be read.
  // When the deadline has already passed (the deposit hold can outlast it), the screen gives the
  // phone number instead of the food form.
  let foodDeadlineLabel: string | null = null
  let foodDeadlinePassed = false
  if (isChristmas) {
    const deadline = await loadChristmasFoodDeadline(supabase, {
      id: preview.tableBookingId,
      booking_date: preview.bookingDate,
      booking_period_id: (booking?.booking_period_id as string | null | undefined) ?? null,
    })
    foodDeadlineLabel = deadline.closesAtIso ? formatBookingMomentForEmail(null, null, deadline.closesAtIso) : null
    foodDeadlinePassed = isChristmasFoodDeadlinePassed(deadline.closesAtIso)
  }

  // Computed once and used twice: rendered directly when the deposit is already
  // settled, and handed to the client as its `success` facts so a capture that
  // completes in the browser lands on the same panel (spec F11), naming the
  // channel the confirmation went by.
  const successDetails: TablePaymentSuccessDetails = {
    guestFirstName,
    christmas: isChristmas ? { foodDeadlineLabel, foodDeadlinePassed } : null,
  }

  if (booking?.payment_status === 'completed') {
    return (
      <GuestShell>
        <TablePaymentSuccessPanel {...successDetails} confirmation="earlier" />
      </GuestShell>
    )
  }

  // Create or reuse a PayPal order (only reuse if still valid on PayPal's side), through the
  // helper shared with the website's create-order route. No return or cancel URL: the guest pays in
  // the PayPal popup and never leaves this page, so there is no redirect to come back from.
  const ensured = await ensureTableDepositOrder(supabase, {
    bookingId: preview.tableBookingId,
    existingOrderId: (booking?.paypal_deposit_order_id as string | null | undefined) ?? null,
    amount: preview.totalAmount,
    currency: preview.currency,
    partySize: preview.partySize,
    customerId: preview.customerId,
    contactEmail: (booking?.contact_email as string | null | undefined) ?? null,
  })

  if (!ensured.ok && ensured.reason === 'order_completed') {
    // PayPal says the stored order is paid, but that is not the same as a confirmed booking:
    // the amount has not been checked or recorded yet, and the recording step can still refuse
    // it (a wrong amount, a lapsed hold). So the booking is only called confirmed when the
    // database says so. Read again: the webhook may have recorded it while PayPal was asked.
    const { data: latest } = await supabase
      .from('table_bookings')
      .select('payment_status, status')
      .eq('id', preview.tableBookingId)
      .single()
    if (latest?.payment_status === 'completed') {
      return (
        <GuestShell>
          <TablePaymentSuccessPanel {...successDetails} confirmation="earlier" />
        </GuestShell>
      )
    }
    return (
      <GuestShell>
        <PaymentBeingCheckedPanel guestFirstName={guestFirstName} />
      </GuestShell>
    )
  }

  if (!ensured.ok && ensured.reason === 'persist_failed') {
    reportDepositPaySetupFailed({
      ...stepBooking,
      detail: {
        reason: 'order_not_saved',
        paypalOrderId: ensured.orderId,
        // Code and message only. Postgres `details` can quote the whole failing row, contact
        // details included, so it is kept out of the record, the log and the alert.
        dbCode: ensured.dbCode ?? undefined,
        dbMessage: redactPii(ensured.dbMessage ?? ''),
      },
    })
    return (
      <PaymentSetupFailedScreen
        lead={formatGuestGreeting(null, 'we could not save your payment setup right now.')}
      />
    )
  }

  if (!ensured.ok) {
    const paypalError = describePayPalError('error' in ensured ? ensured.error : new Error(ensured.reason))
    reportDepositPaySetupFailed({
      ...stepBooking,
      detail: {
        reason: ensured.reason === 'create_failed' ? 'order_create_failed' : ensured.reason,
        paypalStatus: paypalError.status,
        paypalName: paypalError.name,
        paypalIssues: paypalError.issues.length ? paypalError.issues : undefined,
        paypalDebugId: paypalError.debugId,
        paypalMessage: paypalError.message,
      },
    })
    return (
      <PaymentSetupFailedScreen
        lead={formatGuestGreeting(null, 'we could not set up your payment right now.')}
      />
    )
  }

  const paypalOrderId = ensured.orderId

  // Capture server action, 'use server' inside the function body. The steps are the shared table
  // deposit capture (captureTableDeposit, BK-129); only the guest's wording is decided here.
  const bookingIdForCapture = preview.tableBookingId
  const customerIdForCapture = preview.customerId
  const expectedCurrencyForCapture = preview.currency
  async function captureDeposit(captureOrderId: string): Promise<TablePaymentCaptureResult> {
    'use server'
    const refusal = readOnlyRefusal('tableBookings', 'guest')
    if (refusal) return { success: false, error: refusal }
    const result = await captureTableDeposit(createAdminClient(), {
      bookingId: bookingIdForCapture,
      orderId: captureOrderId,
      source: 'guest payment link',
      createdVia: 'guest_table_payment',
      currency: expectedCurrencyForCapture,
    })
    // Paid, or refused and why, recorded against the booking once the guest has their answer.
    reportDepositCaptureOutcome({ tableBookingId: bookingIdForCapture, customerId: customerIdForCapture, result })
    if (result.ok) {
      // The channel that actually reached the guest, so the screen never says "text" for an email.
      // A deposit recorded by an earlier trigger claims no channel; a send that failed asks the
      // guest to call (the sender has already logged and audited it for us).
      return {
        success: true,
        confirmation: result.alreadyRecorded ? 'earlier' : (result.confirmationChannel ?? 'not_sent'),
      }
    }
    return { success: false, error: guestCaptureMessage(result) }
  }

  const paypalClientId = process.env.PAYPAL_CLIENT_ID ?? ''
  const paypalEnvironment = process.env.PAYPAL_ENVIRONMENT ?? 'live'

  return (
    <GuestShell>
      <TablePaymentClient
        orderId={paypalOrderId}
        bookingReference={preview.bookingReference}
        depositAmount={preview.totalAmount}
        currency={preview.currency}
        partySize={preview.partySize}
        holdExpiresAt={preview.holdExpiresAt}
        stillBooked={preview.stillBooked}
        showCancelledMessage={state === 'cancelled'}
        paypalClientId={paypalClientId}
        paypalEnvironment={paypalEnvironment}
        captureAction={captureDeposit}
        stepUrl={`/g/${encodeURIComponent(token)}/table-payment/step`}
        isOutsideSeating={isOutsideSeating}
        greeting={formatGuestGreeting(guestFirstName, 'your booking and deposit details are below.')}
        success={successDetails}
        isChristmas={isChristmas}
      />
    </GuestShell>
  )
}
