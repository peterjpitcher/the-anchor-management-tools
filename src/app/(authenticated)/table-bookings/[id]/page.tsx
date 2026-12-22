import { notFound, redirect } from 'next/navigation'
import { checkUserPermission, getUserPermissions } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { isFohOnlyUser } from '@/lib/foh/user-mode'
import {
  isPreorderEnabled,
  isPreorderSelectionCourse,
  loadPreorderOrder,
} from '@/lib/table-bookings/preorder'
import { getPreorderCutoff } from '@/components/features/table-bookings/preorder/cutoff'
import SeasonalPreorderSection, {
  type PreorderMenuOption,
} from '@/components/features/table-bookings/preorder/SeasonalPreorderSection'
import { PREORDER_SELECTION_COURSES } from '@/types/preorders'
import BookingDetailClient, { type Booking, type BookingDepositRefund } from './BookingDetailClient'
import { resolveCustomerStaffEmailOption } from '@/lib/messaging/staff-email-option'
import {
  buildBookingAuditTrail,
  type AuditLogRow,
  type BookingAuditTrailEntry,
  type LegacyBookingAuditRow,
} from '@/lib/table-bookings/audit-trail'
import { BookingContactEmailNotice } from '@/components/features/bookings/BookingContactEmailNotice'

interface Props {
  params: Promise<{ id: string }>
}

export default async function BookingDetailPage({ params }: Props) {
  const { id } = await params

  const [canView, canEdit, canManage, canRefund, permissionsResult, canManageCustomers] = await Promise.all([
    checkUserPermission('table_bookings', 'view'),
    checkUserPermission('table_bookings', 'edit'),
    checkUserPermission('table_bookings', 'manage'),
    checkUserPermission('table_bookings', 'refund'),
    getUserPermissions(),
    checkUserPermission('customers', 'manage'),
  ])

  if (!canView) redirect('/unauthorized')
  if (permissionsResult.success && permissionsResult.data && isFohOnlyUser(permissionsResult.data)) {
    redirect('/table-bookings/foh')
  }

  const supabase = await createClient()
  // Everything that needs only the booking id is read at once: the booking, its items, its audit
  // trail and its refunds. Read one after another they were five round trips before the page drew.
  const bookingPromise = supabase
    .from('table_bookings')
    .select(`
      id, booking_reference, booking_date, booking_time, party_size,
      created_at, updated_at, committed_party_size, source, internal_notes,
      booking_type, booking_purpose, status, special_requirements,
      dietary_requirements, allergies, celebration_type,
      seated_at, left_at, no_show_at, no_show_marked_at, confirmed_at, cancelled_at, completed_at,
      no_show_marked_by, no_show_follow_up_sent_at, no_show_guest_response, no_show_guest_reason, no_show_guest_responded_at,
      start_datetime, end_datetime, duration_minutes,
      high_chair_count, is_outside_seating, requires_accessible_table, table_pinned,
      booking_period_id, booking_period_name, booking_period_answer, booking_period_requires_preorder,
      christmas_course_counts, christmas_diner_count,
      deposit_waived, is_venue_event, hold_expires_at, reminder_sent, review_sms_sent_at, review_clicked_at,
      sunday_preorder_completed_at, sunday_preorder_cutoff_at, cancellation_reason,
      payment_status, payment_method, paypal_deposit_capture_id, deposit_amount, deposit_amount_locked, card_capture_completed_at,
      deposit_review_needed_at, deposit_review_note,
      contact_email, guest_confirmed_at, event_booking_id,
      customer:customers!table_bookings_customer_id_fkey(
        id, first_name, last_name, mobile_number, email
      ),
      table_booking_tables:booking_table_assignments(
        id, start_datetime, end_datetime,
        table:tables!booking_table_assignments_table_id_fkey(
          id, name, table_number, capacity
        )
      )
    `)
    .eq('id', id)
    .single()

  const itemsPromise = supabase
    .from('table_booking_items')
    .select(`
      id, custom_item_name, quantity, item_type, price_at_booking, special_requests,
      guest_name, menu_dish_id,
      menu_dish:menu_dishes!table_booking_items_menu_dish_id_fkey(id, name)
    `)
    .eq('booking_id', id)
    .order('created_at', { ascending: true })

  const [
    { data: booking, error },
    { data: itemRows, error: itemsError },
    auditTrail,
    depositRefunds,
  ] = await Promise.all([
    bookingPromise,
    itemsPromise,
    loadAuditTrail(supabase, id),
    loadDepositRefunds(id),
  ])

  if (error) {
    // No such booking is a 404. Anything else is the database failing, which is not the same as
    // the booking not existing: the error page says so and offers a retry.
    if (error.code === 'PGRST116') notFound()
    console.error('Error loading booking:', error)
    throw new Error('This booking could not be loaded. Try again in a moment.')
  }
  if (!booking) notFound()

  if (itemsError) {
    console.error('Error loading booking items:', itemsError)
  }

  const rawBooking = booking as any

  // Supabase infers nested joins as arrays; normalise to scalar before passing to the client component
  const customer = Array.isArray(rawBooking.customer) ? (rawBooking.customer[0] ?? null) : rawBooking.customer
  const tableAssignments = Array.isArray(rawBooking.table_booking_tables)
    ? rawBooking.table_booking_tables.map((assignment: any) => {
        const table = Array.isArray(assignment.table) ? (assignment.table[0] ?? null) : assignment.table
        return {
          ...assignment,
          table: table ?? null,
        }
      })
    : []
  const tableBookingItems = Array.isArray(itemRows)
    ? itemRows.map((item: any) => ({
        ...item,
        menu_dish: Array.isArray(item.menu_dish) ? (item.menu_dish[0] ?? null) : (item.menu_dish ?? null),
      }))
    : []
  const normalizedBooking: Booking = {
    ...rawBooking,
    customer: customer ?? null,
    table_booking_tables: tableAssignments,
    table_booking_items: tableBookingItems,
    audit_trail: auditTrail,
  } as unknown as Booking

  // P7: the guest message card offers email when the option is on (and defaults to it for a
  // guest with a usable address). Read only for staff who can send, who are the only ones shown it.
  const [seasonalPreorder, eventLink, emailOption] = await Promise.all([
    loadSeasonalPreorder(rawBooking, canEdit, canManage),
    loadEventLink(supabase, rawBooking.event_booking_id ?? null),
    canEdit ? resolveCustomerStaffEmailOption(customer?.id ?? null) : Promise.resolve(undefined),
  ])

  // The client renders PageLayout itself, so its header can carry the booking's actions.
  return (
    <BookingDetailClient
      booking={normalizedBooking}
      canEdit={canEdit}
      canManage={canManage}
      canRefund={canRefund || canManage}
      depositRefunds={depositRefunds}
      seasonalPreorder={seasonalPreorder}
      emailOption={emailOption}
      eventLink={eventLink}
      contactEmailNotice={rawBooking.contact_email ? (
        <BookingContactEmailNotice
          bookingType="table"
          bookingId={rawBooking.id}
          contactEmail={rawBooking.contact_email}
          customerEmail={customer?.email ?? null}
          canUpdateCustomer={canManageCustomers}
        />
      ) : null}
    />
  )
}

/**
 * The event booking this table belongs to, for the "Linked to event booking" notice (BK-074).
 * Null for an ordinary table booking. A failed read still marks the booking as linked, so the
 * page never offers a cancel that the server would refuse.
 */
async function loadEventLink(
  supabase: Awaited<ReturnType<typeof createClient>>,
  eventBookingId: string | null,
): Promise<{ eventId: string | null; eventName: string | null } | null> {
  if (!eventBookingId) return null
  const { data, error } = await supabase
    .from('bookings')
    .select('id, event_id, event:events(id, name)')
    .eq('id', eventBookingId)
    .maybeSingle()
  if (error) console.error('Error loading the event booking for a table booking:', error)
  const event = Array.isArray(data?.event) ? data?.event[0] : data?.event
  return { eventId: (data?.event_id as string | null | undefined) ?? null, eventName: (event as { name?: string | null } | null)?.name ?? null }
}

/**
 * The refunds recorded against this booking's deposit, or null when they cannot be read.
 *
 * Loaded here with the booking, not fetched by the client, so the page shows a refund as soon as
 * the refund dialog's router.refresh() re-runs this. Null rather than an empty list on failure: an
 * empty list would show a returned deposit as still held and offer to refund it again.
 *
 * payment_refunds is service-role only under RLS, so the read goes through the admin client.
 * Permission was proven at the top of the page, and the booking was read as the user.
 */
/**
 * The booking's audit trail: audit_logs, where every change has been recorded since June, and the
 * legacy booking_audit rows written before then (BK-038). audit_logs is read with the admin
 * client, as the refunds below are: the page has already checked table_bookings view, and the rows
 * are filtered to this one booking. A failed read shows an empty card and is logged.
 */
async function loadAuditTrail(
  supabase: Awaited<ReturnType<typeof createClient>>,
  bookingId: string,
): Promise<BookingAuditTrailEntry[]> {
  const admin = createAdminClient()
  const [logs, legacy] = await Promise.all([
    admin
      .from('audit_logs')
      .select('id, operation_type, user_id, user_email, additional_info, new_values, old_values, created_at')
      .eq('resource_type', 'table_booking')
      .eq('resource_id', bookingId)
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('booking_audit')
      .select('id, event, old_status, new_status, meta, created_at, created_by')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: false }),
  ])
  if (logs.error) console.error('Error loading booking audit logs:', logs.error)
  if (legacy.error) console.error('Error loading legacy booking audit rows:', legacy.error)
  return buildBookingAuditTrail(
    (logs.data ?? []) as AuditLogRow[],
    (legacy.data ?? []) as LegacyBookingAuditRow[],
  )
}

async function loadDepositRefunds(bookingId: string): Promise<BookingDepositRefund[] | null> {
  const admin = createAdminClient()
  const { data, error } = await admin
    .from('payment_refunds')
    .select('id, amount, status')
    .eq('source_type', 'table_booking')
    .eq('source_id', bookingId)
    .order('created_at', { ascending: true })

  if (error) {
    console.error('Error loading booking refunds:', error)
    return null
  }

  return (data ?? []).map((row) => ({
    id: row.id,
    amount: Number(row.amount),
    status: row.status as BookingDepositRefund['status'],
  }))
}

/**
 * The seasonal pre-order block, or null when this booking has nothing to do with one.
 *
 * The pre-order tables are service-role only under RLS, so the read goes through the admin client.
 * Permission was proven at the top of the page before we got here.
 */
async function loadSeasonalPreorder(rawBooking: any, canEdit: boolean, canManage: boolean) {
  // The booking's own snapshot answers this, not the live period row: a guest who said "no, this
  // is not a Christmas dinner" gets the normal menu and owes nobody a choice.
  // A Christmas booking with courses recorded has a seat per guest for a name and a dietary note even
  // when everyone is on 1 course (BK-148), so it gets the card too.
  const hasChristmasCourses = Array.isArray(rawBooking.christmas_course_counts)
  if ((rawBooking.booking_period_requires_preorder !== true && !hasChristmasCourses) || rawBooking.booking_period_answer !== true) {
    return null
  }

  const admin = createAdminClient()
  const [order, preorderEnabled] = await Promise.all([
    loadPreorderOrder(admin, rawBooking.id),
    isPreorderEnabled(admin),
  ])
  if (!order || !order.hasGuestSeats) return null

  // Switched off and never started means there is nothing to show. Switched off with orders
  // already taken still shows them, because hiding what staff typed in would be worse.
  if (!preorderEnabled && order.covers.length === 0) return null

  const menu = order.periodId ? await loadPeriodMenu(admin, order.periodId) : []
  const cutoff = getPreorderCutoff({
    bookingDate: order.bookingDate,
    preorderCutoffDays: order.preorderCutoffDays,
  })

  return (
    <SeasonalPreorderSection
      order={order}
      menu={menu}
      canEdit={canEdit}
      preorderEnabled={preorderEnabled}
      closed={cutoff.closed}
      closesAtIso={cutoff.closesAt?.toISOString() ?? null}
      canRecordLate={canManage}
      bookingConfirmed={rawBooking.status === 'confirmed'}
    />
  )
}

/**
 * The dishes this booking may choose from: the three pre-order courses AND the add-ons.
 *
 * Filtered on `PREORDER_SELECTION_COURSES`, not `PREORDER_COURSES`. The narrower list left add-ons
 * out of this query entirely, so the tick-boxes had nothing to render and a seat's existing add-on
 * read as a dish that had been withdrawn. The table also carries sides, drinks and other, which are
 * nothing to do with a pre-order and stay excluded.
 */
async function loadPeriodMenu(
  admin: ReturnType<typeof createAdminClient>,
  periodId: string,
): Promise<PreorderMenuOption[]> {
  const { data, error } = await admin
    .from('booking_period_menu_items')
    .select('id, course, name, price_gbp, sort_order')
    .eq('period_id', periodId)
    .eq('is_active', true)
    .in('course', PREORDER_SELECTION_COURSES as unknown as string[])
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true })

  if (error) {
    console.error('Error loading seasonal menu for pre-order:', error)
    return []
  }

  const options: PreorderMenuOption[] = []
  for (const row of (data ?? []) as Array<{
    id: string
    course: string
    name: string
    price_gbp: number | string | null
  }>) {
    // The query already restricts the course, so this only fires if a value the app does not know
    // reaches the column. Dropping it beats casting: a dish nobody can classify must not end up
    // offered as somebody's main.
    if (!isPreorderSelectionCourse(row.course)) continue

    const price = row.price_gbp === null ? Number.NaN : Number(row.price_gbp)
    options.push({
      id: row.id,
      course: row.course,
      name: row.name,
      priceGbp: Number.isFinite(price) ? price : null,
    })
  }
  return options
}
