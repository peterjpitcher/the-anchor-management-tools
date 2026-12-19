import { notFound, redirect } from 'next/navigation'
import { getCurrentUserModuleActions } from '@/app/actions/rbac'
import { getPrivateBooking } from '@/app/actions/privateBookingActions'
import { PrivateBookingService } from '@/services/private-bookings'
import { getErrorMessage } from '@/lib/errors'
import { getBookingDepositRefunds, getBookingPaymentHistory } from '@/services/private-bookings'
import { currentUserCanInvoicePrivateBookings } from '@/app/actions/privateBookingInvoice'
import { hasPrivateBookingPermission } from '@/lib/private-bookings/permissions'
import { canViewPrivateBookingPricing, stripPrivateBookingMoney } from '@/lib/private-bookings/pricing-visibility'
import { isDepositAwaitingConfirmation, resolveConfirmationHoldExpiry } from '@/lib/private-bookings/deposit-confirmation'
import type { DepositRefundEntry, PaymentHistoryEntry, PrivateBookingWithDetails } from '@/types/private-bookings'
import {
  buildHireReadinessView,
  loadOneHireReadiness,
  type HireReadinessFacts,
  type HireReadinessView,
  type HireRoom,
} from '@/services/private-bookings/readiness'
import { loadNextStepForBooking, type NextStep } from '@/services/private-bookings/next-step'
import { evaluateConfirmation } from '@/services/private-bookings/confirmation'
import { loadHireNightView, type HireNightView } from '@/services/private-bookings/night-clashes'
import { loadKitchenLoadFor } from '@/services/kitchen-load'
import type { KitchenLoadSummary } from '@/components/kitchen/KitchenLoadEditor'
import PrivateBookingDetailServer from '../PrivateBookingDetailServer'

export const dynamic = 'force-dynamic'
// Sending a document for signature renders its PDF in a headless browser, in a server action
// that runs on this page's function. The default time limit is too tight for a cold start.
export const maxDuration = 60

interface PageProps {
  params: Promise<{
    id: string
  }>
  searchParams?: Promise<{ history?: string }>
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

/** A read's result or its error, so reads can run together and each fail on its own. */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
}

export default async function PrivateBookingDetailPage({ params, searchParams }: PageProps) {
  const [resolvedParams, resolvedSearchParams] = await Promise.all([params, searchParams])
  const bookingId = resolvedParams?.id

  if (!bookingId) {
    notFound()
  }

  const errors: string[] = []

  let canViewPricing = false
  let canView = false
  let canEdit = false
  let canDelete = false
  let canManageDeposits = false
  let canSendSms = false
  let canManageSpaces = false
  let canManageCatering = false
  let canManageVendors = false
  let canEditPayments = false
  let canRefund = false
  let canOverrideCapacity = false

  const permissionsResult = await getCurrentUserModuleActions('private_bookings')

  if ('error' in permissionsResult) {
    if (permissionsResult.error === 'Not authenticated') {
      redirect('/login')
    }

    console.error('Unable to verify private bookings permissions', permissionsResult.error)
    errors.push('We could not verify your access to private bookings; some actions may be limited.')
  } else {
    const actions = new Set(permissionsResult.actions)

    canView = hasPrivateBookingPermission(actions, 'view')
    canViewPricing = canViewPrivateBookingPricing(actions)
    canEdit = hasPrivateBookingPermission(actions, 'edit')
    canDelete = hasPrivateBookingPermission(actions, 'delete')
    canManageDeposits = actions.has('manage_deposits') || actions.has('manage')
    canSendSms = hasPrivateBookingPermission(actions, 'send')
    canManageSpaces = actions.has('manage_spaces') || actions.has('manage')
    canManageCatering = actions.has('manage_catering') || actions.has('manage')
    canManageVendors = actions.has('manage_vendors') || actions.has('manage')
    canEditPayments = actions.has('manage')
    canRefund = actions.has('refund') || actions.has('manage')
    // D24: a manager can allow more guests than the rooms hold (the action checks again).
    canOverrideCapacity = actions.has('gm_override')
  }

  if (!canView && errors.length === 0) {
    redirect('/unauthorized')
  }

  // Everything the page reads that needs only the booking id starts at once. The booking itself
  // is read straight from the service: the permissions above already allow viewing, so the
  // action's own permission check would only repeat them. If those permissions could not be read,
  // the action is used, so its check still stands.
  const fullHistory = resolvedSearchParams?.history === 'all'
  const bookingPromise: Promise<{ data?: PrivateBookingWithDetails | null; error?: string }> = canView
    ? PrivateBookingService.getBookingById(bookingId, { fullHistory }).then(
        // The action strips the money for staff without view_pricing; this direct read must too.
        (data) => ({ data: canViewPricing ? data : stripPrivateBookingMoney(data) }),
        (error: unknown) => {
          console.error('Error fetching private booking:', error)
          return { error: getErrorMessage(error) }
        },
      )
    : getPrivateBooking(bookingId)
  // Refunds load with the payments: a list missing a refund would show the deposit as still held.
  // Without view_pricing neither is read at all (owner decision, 19 December 2026).
  const moneyPromise = canViewPricing
    ? settle(Promise.all([getBookingPaymentHistory(bookingId), getBookingDepositRefunds(bookingId)]))
    : null
  const readinessPromise = settle(loadOneHireReadiness(bookingId))
  const hireNightPromise = settle(loadHireNightView(bookingId))
  // Invoicing is super_admin only. The server action re-checks this on every
  // call; asking here just avoids showing a manager a button that will refuse.
  // Non-fatal: the button simply stays hidden.
  const canInvoicePromise = currentUserCanInvoicePrivateBookings().catch(() => false)

  let bookingData: PrivateBookingWithDetails | null = null

  const result = await bookingPromise

  if (!result || result.error) {
    const message = result?.error ?? 'Failed to load booking details.'

    if (message.toLowerCase().includes('permission')) {
      redirect('/unauthorized')
    }

    if (message === 'Booking not found') {
      notFound()
    }

    errors.push(message)
  } else {
    bookingData = result.data ?? null
  }

  let paymentHistory: PaymentHistoryEntry[] = []
  let depositRefunds: DepositRefundEntry[] = []
  // Payments and refunds are money: staff without view_pricing get neither (pricing-visibility.ts).
  if (bookingData && moneyPromise) {
    const money = await moneyPromise
    if (money.ok) {
      ;[paymentHistory, depositRefunds] = money.value
    } else {
      console.error('Failed to load booking payment history', money.error)
      errors.push('Payment history could not be loaded. Refresh before recording a payment.')
      bookingData = null
    }
  }

  if (!bookingData && errors.length === 0) {
    errors.push('We could not load this booking.')
  }

  // Deposit confirmation (owner decision, 11 September 2026): a deposit the guest has not
  // been told about shows on the page with the Confirm deposit action, and the deadline confirming
  // would set.
  let depositConfirmation: { awaiting: boolean; holdExpiryPreview: string | null } = {
    awaiting: false,
    holdExpiryPreview: null,
  }
  if (bookingData && isDepositAwaitingConfirmation(bookingData)) {
    let holdExpiryPreview: string | null = null
    try {
      holdExpiryPreview = resolveConfirmationHoldExpiry(bookingData, new Date())
    } catch (_err) {
      // An unreadable event date: the dialog simply leaves the deadline out.
    }
    depositConfirmation = { awaiting: true, holdExpiryPreview }
  }

  // Rooms, guest count and a paid deposit that did not confirm the booking (review BK-005 and
  // BK-007). If this cannot be read the page says so, rather than looking as if all is well.
  let hireReadiness: HireReadinessView | null = null
  let hireReadinessError = false
  // Kept for the Next step bar, so the page does not read them twice.
  let readinessFacts: HireReadinessFacts | null = null
  let readinessRooms: HireRoom[] = []
  if (bookingData) {
    const readiness = await readinessPromise
    if (readiness.ok) {
      readinessFacts = readiness.value.facts
      readinessRooms = readiness.value.rooms
      try {
        hireReadiness = buildHireReadinessView(readinessFacts, readinessRooms)
      } catch (error) {
        console.error('Failed to load private hire readiness', error)
        hireReadinessError = true
      }
    } else {
      console.error('Failed to load private hire readiness', readiness.error)
      hireReadinessError = true
    }
  }

  const booking = bookingData
  // The second round: reads that need the booking or the readiness facts, together.
  const [liveConfirmation, nextStepResult, kitchenResult, hireNightResult, canInvoice] = await Promise.all([
    // A paid draft shows what blocks it now, not what blocked it when the deposit landed: the
    // contract may have been signed or the risk approved since. The reasons stored at payment
    // time stay as the fallback when the live check cannot run.
    booking && hireReadiness?.paidNotConfirmed
      ? settle(evaluateConfirmation(booking.id, undefined, { mode: 'recheck' }))
      : null,
    // What the booking needs next, for the bar at the top of the page. Without the readiness facts
    // there is no honest answer, and the page already says the rooms could not be checked.
    booking && readinessFacts
      ? settle(
          loadNextStepForBooking({
            booking,
            facts: readinessFacts,
            rooms: readinessRooms,
            refundedTotal: depositRefunds
              .filter((refund) => refund.status === 'completed')
              .reduce((sum, refund) => sum + refund.amount, 0),
          }),
        )
      : null,
    // The covers the kitchen counts for this hire against online food bookings (D29, BK-072).
    booking && (booking.status === 'draft' || booking.status === 'confirmed') && booking.event_date && !booking.date_tbd
      ? settle(loadKitchenLoadFor('private_booking', booking.id, booking.event_date))
      : null,
    booking ? hireNightPromise : null,
    canInvoicePromise,
  ])

  if (liveConfirmation) {
    if (!liveConfirmation.ok) {
      console.error('Failed to load private hire readiness', liveConfirmation.error)
      hireReadinessError = true
    } else if (hireReadiness?.paidNotConfirmed && !liveConfirmation.value.blockers.some((blocker) => blocker.code === 'check_failed')) {
      hireReadiness = {
        ...hireReadiness,
        paidNotConfirmed: {
          ...hireReadiness.paidNotConfirmed,
          reasons: liveConfirmation.value.blockers.map((blocker) => blocker.message),
          live: true,
        },
      }
    }
  }

  let nextStep: NextStep | null = null
  if (nextStepResult) {
    if (nextStepResult.ok) {
      nextStep = nextStepResult.value
    } else {
      console.error('Failed to work out the next step of a private booking', nextStepResult.error)
    }
  }

  // Diners, event seats and events in this hire's rooms that night (BK-070, BK-071, D24). If this
  // cannot be read the page says so, rather than looking as if the night is clear.
  let hireNight: HireNightView | null = null
  let hireNightError = false
  if (hireNightResult) {
    if (hireNightResult.ok) {
      hireNight = hireNightResult.value
    } else {
      console.error('Failed to load the private hire night', hireNightResult.error)
      hireNightError = true
    }
  }

  let kitchen: KitchenLoadSummary | null = null
  let kitchenError = false
  if (booking && kitchenResult) {
    if (kitchenResult.ok) {
      const load = kitchenResult.value
      kitchen = {
        load: load ? { covers: load.covers, foodTime: load.foodTime } : null,
        covers: booking.kitchen_covers ?? null,
        foodTime: booking.kitchen_food_time ? String(booking.kitchen_food_time).slice(0, 5) : null,
      }
    } else {
      console.error('Failed to load the kitchen covers for a private hire', kitchenResult.error)
      kitchenError = true
    }
  }

  const initialError = errors.length > 0 ? errors.join(' ') : null

  return (
    <PrivateBookingDetailServer
      bookingId={bookingId}
      booking={bookingData}
      permissions={{
        canEdit,
        canDelete,
        canManageDeposits,
        canSendSms,
        canManageSpaces,
        canManageCatering,
        canManageVendors,
        canEditPayments,
        canRefund,
        canInvoice,
        canViewPricing,
      }}
      paymentHistory={paymentHistory}
      depositRefunds={depositRefunds}
      depositConfirmation={depositConfirmation}
      hireReadiness={hireReadiness}
      hireReadinessError={hireReadinessError}
      hireNight={hireNight}
      hireNightError={hireNightError}
      kitchen={kitchen}
      kitchenError={kitchenError}
      canOverrideCapacity={canOverrideCapacity}
      nextStep={nextStep}
      initialError={initialError}
    />
  )
}
