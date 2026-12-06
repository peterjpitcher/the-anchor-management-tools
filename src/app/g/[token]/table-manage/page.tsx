import { createAdminClient } from '@/lib/supabase/admin'
import { headers } from 'next/headers'
import { checkGuestTokenThrottle } from '@/lib/guest/token-throttle'
import { formatGuestGreeting, getCustomerFirstNameById } from '@/lib/guest/names'
import {
  getGuestCancellationRefundNotice,
  getTableManagePreviewByRawToken,
} from '@/lib/table-bookings/manage-booking'
import {
  DetailRow,
  GuestAlert,
  GuestAmount,
  GuestBadge,
  GuestBlockedState,
  GuestButton,
  GuestCard,
  GuestField,
  GuestInput,
  GuestIntro,
  GuestShell,
  GuestTextarea,
  GUEST_BANNER_TONE,
  GUEST_MUTED_CLASS,
  guestBadgeToneForStatus,
  guestFieldControlProps,
} from '@/components/features/guest'
import { GuestSubmitButton } from '@/components/features/shared/GuestSubmitButton'
import { GuestCancelBooking } from '@/components/features/shared/GuestCancelBooking'
import { GUEST_CONTACT } from '@/lib/guest-contact'
import { LARGE_GROUP_DEPOSIT_PER_PERSON_GBP, LARGE_GROUP_DEPOSIT_THRESHOLD } from '@/lib/table-bookings/deposit'
import { logger } from '@/lib/logger'
import { loadBookerPreorderView, type BookerPreorderView } from './preorder-data'
import { PreorderSection } from './PreorderSection'
import { loadGuestChristmasParty, type GuestChristmasParty } from './christmas-party-data'
import { ChristmasPartySection } from './ChristmasPartySection'
import { ChristmasFoodSection, type ChristmasFoodSectionProps } from './ChristmasFoodSection'
import { buildFoodMenu, buildFoodSeatViews, loadChristmasTierPrices, loadFoodInviteLedger, type FoodInviteLedger } from './food-data'
import { isMessagingFlagOn } from '@/lib/messaging/flags'
import {
  CHRISTMAS_MIN_PARTY_SIZE,
  DEFAULT_CHRISTMAS_ONLINE_PARTY_LIMIT,
  isChristmasBookingType
} from '@/lib/table-bookings/christmas'
import { readChristmasOnlinePartyLimit } from '@/lib/table-bookings/party-limit'

/** Names the flow at the top of the page, per the approved kicker list. */
// Static and non-personal on purpose: no token, customer name or booking reference may reach
// a browser title or history entry. This route is noindex via the X-Robots-Tag header.
export const metadata = { title: 'Manage your booking - The Anchor' }

const KICKER = 'Table booking'

/*
  What the special-requirements box is for, said before the guest types rather than buried in a
  privacy page. Dietary and allergy details are special-category data, and the condition we rely on
  is the guest telling us themselves so we can cater for them. That only holds if they were told
  what it is used for at the point of asking, so this line is the basis, not decoration. It must
  stay ABOVE the textarea, which is where `GuestField` renders a hint.

  It also names the phone as the route for a serious allergy. A text box read hours later by
  whoever is on shift is not a safe channel for something that could put someone in hospital, and
  saying so is more honest than implying the box is enough.
*/
const NOTES_HINT = `Only our kitchen and floor team see this, and we keep it so we can cater for you on a future visit. If you have a serious allergy, please ring us on ${GUEST_CONTACT.phoneDisplay} as well, so we can talk it through properly.`

function formatDateTime(value?: string | null): string {
  if (!value) return 'Unknown'

  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: 'h12'
    }).format(new Date(value))
  } catch {
    return 'Unknown'
  }
}

function humanizeStatus(status?: string | null): string {
  switch (status) {
    case 'confirmed':
      return 'Confirmed'
    case 'pending_deposit':
      return 'Awaiting deposit'
    case 'cancelled':
      return 'Cancelled'
    case 'no_show':
      return 'No show'
    case 'completed':
      return 'Completed'
    case 'seated':
      return 'Seated'
    default:
      return status ? status.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase()) : 'Unknown'
  }
}

function mapBlockedReason(reason?: string): string {
  switch (reason) {
    case 'invalid_token':
      return 'This manage booking link is not valid.'
    case 'expired_token':
      // Told apart from an invalid link on purpose. "Not valid" sends a guest whose link has
      // simply run out looking for another email instead of ringing us.
      return 'This manage booking link has expired. Call us and we will change or cancel your booking for you.'
    case 'booking_not_found':
      return 'This booking was not found.'
    case 'token_customer_mismatch':
      return 'This link does not match the booking.'
    case 'booking_time_missing':
      return 'Booking time details are missing.'
    case 'rate_limited':
      return 'Too many attempts were made with this link. Please wait a few minutes and try again.'
    default:
      return 'This booking cannot be managed with this link.'
  }
}

/**
 * `christmasLimit` is the online Christmas ceiling (table_booking_max_party_christmas_online), read only
 * when the banner needs it.
 */
function statusMessage(
  status?: string,
  christmasLimit: number = DEFAULT_CHRISTMAS_ONLINE_PARTY_LIMIT
): { tone: 'green' | 'amber' | 'red'; text: string } | null {
  switch (status) {
    case 'updated':
      return { tone: 'green', text: 'Booking updated.' }
    case 'cancelled':
      return { tone: 'green', text: 'Booking cancelled.' }
    case 'christmas_updated':
      return {
        tone: 'green',
        text: "Your numbers are updated. We'll check your deposit against the new numbers and let you know if anything needs to change."
      }
    case 'christmas_closed':
      return {
        tone: 'red',
        text: `The deadline for changing your Christmas numbers online has passed. Please call us on ${GUEST_CONTACT.phoneDisplay} and we'll help.`
      }
    case 'christmas_size':
      return {
        tone: 'red',
        text: `Online, Christmas bookings are for ${CHRISTMAS_MIN_PARTY_SIZE} to ${christmasLimit} guests. Please call us on ${GUEST_CONTACT.phoneDisplay} and we'll help.`
      }
    case 'christmas_no_change':
      return { tone: 'amber', text: 'Tick anyone not coming, or add guests, then press Update numbers.' }
    case 'christmas_changed':
      return { tone: 'amber', text: 'Your numbers changed while this page was open, so nothing was saved. Please check the list below and try again.' }
    case 'christmas_call':
      return { tone: 'red', text: `To change numbers for Christmas dinner, please call us on ${GUEST_CONTACT.phoneDisplay}.` }
    case 'error':
      return { tone: 'red', text: 'We could not process that request. Please try again.' }
    case 'rate_limited':
      return { tone: 'red', text: 'Too many attempts were made. Please wait a few minutes and try again.' }
    // A bigger party we cannot fit online. Your booking is unchanged, and the phone is the way on.
    case 'no_table':
      return {
        tone: 'amber',
        text: `We don't have a table free for that many people at your time, so your booking hasn't changed. Call us on ${GUEST_CONTACT.phoneDisplay} and we'll see what we can do.`
      }
    case 'slot_full':
      return {
        tone: 'amber',
        text: `The kitchen is full at your time, so we can't add more people online and your booking hasn't changed. Call us on ${GUEST_CONTACT.phoneDisplay} and we'll see what we can do.`
      }
    // The table belongs to an event booking, which a person changes with its tickets (BK-074).
    case 'event_linked':
      return {
        tone: 'amber',
        text: `This table is part of your event booking, so it can't be changed here and your booking hasn't changed. Call us on ${GUEST_CONTACT.phoneDisplay} and we'll help.`
      }
    case 'too_large':
      return {
        tone: 'amber',
        text: `That's more people than we can book online, so your booking hasn't changed. Call us on ${GUEST_CONTACT.phoneDisplay} and we'll help.`
      }
    default:
      return null
  }
}

function preorderMessage(preorder?: string): { tone: 'green' | 'amber' | 'red'; text: string } | null {
  switch (preorder) {
    case 'saved':
      return { tone: 'green', text: 'Food choices saved.' }
    case 'seats_removed':
      return {
        tone: 'amber',
        text: 'Party size updated. We have removed the food choices for the seats you dropped.'
      }
    case 'error':
      return { tone: 'red', text: 'We could not save your food choices. Please check the seats marked below.' }
    case 'rate_limited':
      return {
        tone: 'red',
        text: 'Too many saves in a short time. Please wait a few minutes and try again.'
      }
    default:
      return null
  }
}

export default async function TableManageBookingPage({
  params,
  searchParams
}: {
  params: Promise<{ token: string }>
  searchParams: Promise<{ confirmCancel?: string; status?: string; preorder?: string; seat?: string; reason?: string }>
}) {
  const { token } = await params
  const query = await searchParams
  const manageUrl = `/g/${token}/table-manage`
  const actionUrl = `${manageUrl}/action`
  const confirmCancel = query.confirmCancel === '1'
  const headerValues = await headers()
  const throttle = await checkGuestTokenThrottle({
    headers: headerValues,
    rawToken: token,
    scope: 'guest_table_manage_view',
    maxAttempts: 80
  })

  if (!throttle.allowed) {
    return (
      <GuestShell width="wide">
        <GuestBlockedState
          kicker={KICKER}
          heading="Manage booking unavailable"
          lead={formatGuestGreeting(null, 'we could not load your booking details right now.')}
          reason={mapBlockedReason('rate_limited')}
          primaryAction={{ label: `Call ${GUEST_CONTACT.phoneDisplay}`, href: GUEST_CONTACT.telHref }}
          secondaryAction={{ label: 'Back to The Anchor', href: GUEST_CONTACT.website }}
        />
      </GuestShell>
    )
  }

  const supabase = createAdminClient()
  const preview = await getTableManagePreviewByRawToken(supabase, token)

  const banner = statusMessage(
    query.status,
    query.status === 'christmas_size' ? await readChristmasOnlinePartyLimit(supabase) : undefined
  )

  if (preview.state !== 'ready') {
    return (
      <GuestShell width="wide">
        <GuestBlockedState
          kicker={KICKER}
          heading="Manage booking unavailable"
          lead={formatGuestGreeting(null, 'we could not load your booking details right now.')}
          reason={mapBlockedReason(preview.reason)}
          primaryAction={{ label: `Call ${GUEST_CONTACT.phoneDisplay}`, href: GUEST_CONTACT.telHref }}
          secondaryAction={{ label: 'Back to The Anchor', href: GUEST_CONTACT.website }}
        />
      </GuestShell>
    )
  }

  const guestFirstName = await getCustomerFirstNameById(supabase, preview.customer_id)

  // Deliberately not gated on `can_edit`: that also refuses a booking still awaiting its deposit,
  // which is exactly the Christmas case. A booking that is off the books shows nothing.
  const bookingIsLive = preview.status !== 'cancelled' && preview.status !== 'no_show'

  let preorderView: BookerPreorderView | null = null
  // Told apart from "this booking has no pre-order" on purpose: a null view is a booking that was
  // never going to show food choices, while this is a booking that should have and could not.
  let preorderLoadFailed = false
  if (bookingIsLive && preview.table_booking_id) {
    try {
      preorderView = await loadBookerPreorderView(supabase, preview.table_booking_id)
    } catch (error) {
      // A fault in the pre-order section must not take the whole page down with it. The booking
      // details and the cancel button are what this link exists for, and a guest who cannot cancel
      // because the Christmas menu failed to load is a worse outcome than a missing form.
      //
      // Silence is worse still. A guest who followed a "choose your food" reminder used to land on
      // a page with no food section, no reason and no way forward, so the failure is now said out
      // loud with the phone number on it (spec F28).
      preorderLoadFailed = true
      logger.warn('Guest table-manage could not load the pre-order section', {
        metadata: {
          tableBookingId: preview.table_booking_id,
          error: error instanceof Error ? error.message : String(error)
        }
      })
    }
  }

  // A booking with a course list (every Christmas booking since the food link release) gets the
  // food page: a line per guest, the menu panel and the guest links (spec section 2, step 3). Each
  // extra it needs fails on its own, so a missing price list or ledger never hides the food page.
  let food: ChristmasFoodSectionProps | null = null
  if (preorderView?.order.courseCounts && preview.table_booking_id) {
    const tableBookingId = preview.table_booking_id
    const view = preorderView
    const [prices, ledger, copyEnabled] = await Promise.all([
      loadChristmasTierPrices(supabase, view.order.bookingDate).catch((error: unknown) => {
        logger.error('Guest food page could not load the Christmas prices', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { tableBookingId },
        })
        return null
      }),
      loadFoodInviteLedger(supabase, tableBookingId).catch((error: unknown): FoodInviteLedger => {
        logger.error('Guest food page could not load the guest invite ledger', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { tableBookingId },
        })
        return new Map()
      }),
      isMessagingFlagOn('table_preorder_choices_copy').catch(() => false),
    ])
    food = {
      seats: buildFoodSeatViews(view.order, ledger),
      menu: buildFoodMenu(view),
      prices,
      cutoff: view.cutoff,
      endpoint: `${manageUrl}/food`,
      copyEnabled,
    }
  }

  // Christmas numbers change through their own form (BK-053, D21), never the plain party-size box.
  const isChristmas = isChristmasBookingType(preview.booking_type ?? null)
  let christmasParty: GuestChristmasParty | null = null
  if (isChristmas && preview.can_edit && preview.table_booking_id) {
    try {
      christmasParty = await loadGuestChristmasParty(supabase, preview.table_booking_id)
    } catch (error) {
      // The rest of the page still works; the numbers card falls back to "please call us".
      logger.error('Guest table-manage could not load the Christmas numbers', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { tableBookingId: preview.table_booking_id }
      })
      christmasParty = {
        courseCounts: null,
        seatNames: [],
        canChangeOnline: false,
        closesAt: null,
        maxPartySize: DEFAULT_CHRISTMAS_ONLINE_PARTY_LIMIT
      }
    }
  }

  // Said before the guest saves (BK-044): a party growing to the group threshold owes the group
  // deposit. SSOT section 7's standard line, from the live threshold and rate, then what happens.
  // Since 6 December 2026 the table is held, not kept, until the deposit is paid, so it says so;
  // a change inside 24 hours of the visit keeps the table with the deposit owed.
  // Not shown to a Christmas booking, whose deposit is per person at any size, or to a party
  // already over the threshold, which has already been asked.
  const partySizeHint =
    !isChristmas && Number(preview.party_size || 1) < LARGE_GROUP_DEPOSIT_THRESHOLD
      ? `Groups of ${LARGE_GROUP_DEPOSIT_THRESHOLD} or more: a £${LARGE_GROUP_DEPOSIT_PER_PERSON_GBP} per person deposit, fully deducted from your bill. If your party grows to ${LARGE_GROUP_DEPOSIT_THRESHOLD} or more, you'll go straight to the payment page when you save. If your visit is more than 24 hours away, we'll hold your table for up to 24 hours while you pay.`
      : undefined

  const preorderBanner = preorderMessage(query.preorder)
  const errorSeat = Number.parseInt(query.seat || '', 10)
  const bookingReference = preview.booking_reference || preview.table_booking_id
  const statusLabel = humanizeStatus(preview.status)

  return (
    <GuestShell width="wide">
      <GuestIntro
        kicker={KICKER}
        title="Manage table booking"
        lead={formatGuestGreeting(guestFirstName, 'your booking details are below.')}
      />

      {/* `role="alert"` on both banners is what this page has always sent. Kept verbatim. */}
      {banner && (
        <GuestAlert tone={GUEST_BANNER_TONE[banner.tone]} role="alert">
          {banner.text}
        </GuestAlert>
      )}

      {preorderBanner && (
        <GuestAlert tone={GUEST_BANNER_TONE[preorderBanner.tone]} role="alert">
          {preorderBanner.text}
        </GuestAlert>
      )}

      <GuestCard variant="accent">
        <div className="flex flex-col gap-guest-md">
          <div className="flex items-start justify-between gap-4">
            <GuestAmount label="Booking" value={bookingReference} size="title" />

            <GuestBadge tone={guestBadgeToneForStatus(statusLabel)} dot className="mt-1">
              {statusLabel}
            </GuestBadge>
          </div>

          <div>
            <DetailRow label="Time" value={formatDateTime(preview.start_datetime)} />
            <DetailRow
              label="Table"
              value={preview.is_outside_seating ? 'Outside' : (preview.table_name || 'Unassigned')}
            />
            <DetailRow label="Party size" value={preview.party_size || 1} />
          </div>
        </div>
      </GuestCard>

      {!preview.can_edit ? (
        <GuestCard>
          <p className={GUEST_MUTED_CLASS}>
            {preview.event_linked
              ? `This table is part of your event booking. To change it, please call us on ${GUEST_CONTACT.phoneDisplay}.`
              : 'Booking changes are no longer available. Please call to make any changes.'}
          </p>
        </GuestCard>
      ) : (
        <GuestCard>
          <form method="post" action={actionUrl} className="flex flex-col gap-guest-lg">
            <input type="hidden" name="action" value="update" />

            {!isChristmas && (
              <GuestField id="party_size" label="Party size" required hint={partySizeHint}>
                <GuestInput
                  {...guestFieldControlProps({ id: 'party_size', required: true, hint: partySizeHint })}
                  name="party_size"
                  type="number"
                  min="1"
                  max="20"
                  defaultValue={String(preview.party_size || 1)}
                />
              </GuestField>
            )}

            <GuestField id="notes" label="Special requirements" hint={NOTES_HINT}>
              <GuestTextarea
                {...guestFieldControlProps({ id: 'notes', hint: NOTES_HINT })}
                name="notes"
                rows={3}
                defaultValue={preview.special_requirements || ''}
                placeholder="Allergies, dietary needs, accessibility requirements, etc."
              />
            </GuestField>

            <div>
              <GuestSubmitButton loadingText="Saving...">Save changes</GuestSubmitButton>
            </div>
          </form>
        </GuestCard>
      )}

      {christmasParty && <ChristmasPartySection {...christmasParty} actionUrl={actionUrl} />}

      {preorderLoadFailed && (
        <GuestAlert
          tone="problem"
          title="We could not load your food choices"
          action={
            <GuestButton as="a" href={GUEST_CONTACT.telHref} variant="outline" size="sm">
              Call {GUEST_CONTACT.phoneDisplay}
            </GuestButton>
          }
        >
          Your booking itself is fine, and you can still change or cancel it on this page. Please
          ring us and we will take your food choices over the phone.
        </GuestAlert>
      )}

      {food && <ChristmasFoodSection {...food} />}

      {preorderView && !food && (
        <PreorderSection
          {...preorderView}
          actionUrl={actionUrl}
          errorSeat={Number.isFinite(errorSeat) && errorSeat > 0 ? errorSeat : null}
        />
      )}

      {preview.can_cancel && (
        <GuestCancelBooking
          actionUrl={actionUrl}
          confirmCancel={confirmCancel}
          manageUrl={manageUrl}
          // Read only at the confirmation step, which is the one place a guest is deciding
          // whether the money comes back. Cancelling here now refunds the deposit, so the terms
          // belong in front of them before they press the button.
          refundNotice={
            confirmCancel && preview.table_booking_id
              ? await getGuestCancellationRefundNotice(supabase, preview.table_booking_id)
              : null
          }
        />
      )}
    </GuestShell>
  )
}
