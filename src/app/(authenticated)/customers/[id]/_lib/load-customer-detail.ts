import 'server-only'

import { createClient } from '@/lib/supabase/server'
import { logger } from '@/lib/logger'
import { MessageService, type CustomerSmsState } from '@/services/messages'
import { getCustomerConsentAudit } from '@/app/actions/customerSmsActions'
import {
  getCustomerLabelAssignments,
  getCustomerLabels,
  type CustomerLabel,
  type CustomerLabelAssignment,
} from '@/app/actions/customer-labels'
import { getCustomerEmailBlock, type CustomerEmailBlock } from '@/app/actions/emailSuppressionActions'
import type {
  CustomerBookings,
  CustomerEventBooking,
  CustomerParkingBooking,
  CustomerPrivateBooking,
  CustomerTableBooking,
} from './booking-rows'
import type {
  BookingLoadSummary,
  CategoryPreference,
  ConsentAuditEntry,
  CustomerDetail,
  CustomerPagePermissions,
  MergedIntoCustomer,
  SmsStatsSummary,
} from './types'

/** Each booking type shows its most recent (and upcoming) bookings first, this many at most. */
export const BOOKINGS_PER_TYPE = 50
/** "Show All" still asks for no more than one Supabase response holds. */
const ALL_BOOKINGS_CAP = 1000
/** The Consent Audit card lists this many of the latest records. */
const CONSENT_AUDIT_SHOWN = 8

export interface CustomerDetailPageData {
  customer: CustomerDetail
  mergedInto: MergedIntoCustomer | null
  bookings: CustomerBookings
  bookingLoad: BookingLoadSummary
  categoryPreferences: CategoryPreference[]
  smsStats: SmsStatsSummary | null
  labelAssignments: CustomerLabelAssignment[]
  /** Every label, for the editor. Only read when the editor is shown. */
  availableLabels: CustomerLabel[]
  labelsError: string | null
  consentAudit: ConsentAuditEntry[]
  consentAuditError: string | null
  emailBlock: CustomerEmailBlock | null
}

interface QueryError {
  code?: string
  message: string
}

interface CustomerRow {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  mobile_number: string | null
  created_at: string
  sms_opt_in: boolean | null
  sms_delivery_failures: number | null
  last_sms_failure_reason: string | null
  last_successful_sms_at: string | null
  sms_deactivated_at: string | null
  sms_deactivation_reason: string | null
  whatsapp_opt_in: boolean | null
  whatsapp_status: string | null
  whatsapp_delivery_failures: number | null
  last_whatsapp_failure_reason: string | null
  last_successful_whatsapp_at: string | null
  last_whatsapp_inbound_at: string | null
  internal_notes: string | null
  merged_into_customer_id: string | null
}

/** PostgREST returns a to-one embed as an object, or as a one-item array on older relations. */
type Embedded<T> = T | T[] | null

function one<T>(value: Embedded<T> | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

interface TableBookingRow {
  id: string
  booking_reference: string | null
  booking_date: string | null
  booking_time: string | null
  start_datetime: string | null
  party_size: number | null
  booking_type: string | null
  booking_purpose: string | null
  status: string | null
  source: string | null
  created_at: string | null
  high_chair_count: number | null
  is_outside_seating: boolean | null
  event_booking_id: string | null
  assignments: Array<{ table: Embedded<{ name: string | null; table_number: string | number | null }> }> | null
}

interface EventBookingRow {
  id: string
  event_id: string | null
  status: string | null
  seats: number | null
  is_reminder_only: boolean | null
  created_at: string | null
  event: Embedded<{
    id: string
    name: string
    date: string | null
    time: string | null
    event_status: string | null
    category: Embedded<{ id: string; name: string }>
  }>
}

interface PrivateBookingRow {
  id: string
  event_date: string | null
  start_time: string | null
  status: string | null
  event_type: string | null
  guest_count: number | null
  total_amount: number | null
  calculated_total: number | null
  gross_total: number | null
  created_at: string | null
}

interface ParkingBookingRow {
  id: string
  reference: string | null
  start_at: string | null
  end_at: string | null
  status: string | null
  payment_status: string | null
  vehicle_registration: string | null
  created_at: string | null
}

interface CategoryStatRow {
  category_id: string
  times_attended: number | null
  event_category: Embedded<{ id: string; name: string }>
}

interface ConsentRow {
  id: string
  captured_at: string | null
  channel: string | null
  purpose: string | null
  status: string | null
  source: string | null
  capture_method: string | null
  consent_text_version: string | null
}

interface ListResult<T> {
  data: T[] | null
  error: QueryError | null
  count?: number | null
}

function mapCustomer(row: CustomerRow): CustomerDetail {
  return {
    id: row.id,
    firstName: row.first_name ?? '',
    lastName: row.last_name,
    email: row.email,
    mobileNumber: row.mobile_number,
    createdAt: row.created_at,
    smsOptIn: row.sms_opt_in,
    smsDeliveryFailures: row.sms_delivery_failures,
    lastSmsFailureReason: row.last_sms_failure_reason,
    lastSuccessfulSmsAt: row.last_successful_sms_at,
    smsDeactivatedAt: row.sms_deactivated_at,
    smsDeactivationReason: row.sms_deactivation_reason,
    whatsappOptIn: row.whatsapp_opt_in,
    whatsappStatus: row.whatsapp_status,
    whatsappDeliveryFailures: row.whatsapp_delivery_failures,
    lastWhatsappFailureReason: row.last_whatsapp_failure_reason,
    lastSuccessfulWhatsappAt: row.last_successful_whatsapp_at,
    lastWhatsappInboundAt: row.last_whatsapp_inbound_at,
    internalNotes: row.internal_notes,
    mergedIntoCustomerId: row.merged_into_customer_id,
  }
}

function smsStateOf(row: CustomerRow): CustomerSmsState {
  return {
    sms_opt_in: row.sms_opt_in,
    sms_delivery_failures: row.sms_delivery_failures,
    last_sms_failure_reason: row.last_sms_failure_reason,
    last_successful_sms_at: row.last_successful_sms_at,
    sms_deactivated_at: row.sms_deactivated_at,
    sms_deactivation_reason: row.sms_deactivation_reason,
  }
}

function mapTableBooking(row: TableBookingRow): CustomerTableBooking {
  return {
    id: row.id,
    bookingReference: row.booking_reference || null,
    bookingDate: row.booking_date || null,
    bookingTime: row.booking_time || null,
    startDatetime: row.start_datetime || null,
    partySize: row.party_size ?? null,
    bookingType: row.booking_type || null,
    bookingPurpose: row.booking_purpose || null,
    status: row.status || null,
    source: row.source || null,
    createdAt: row.created_at || null,
    highChairCount: row.high_chair_count ?? null,
    isOutsideSeating: row.is_outside_seating ?? null,
    eventBookingId: row.event_booking_id || null,
    tableNames: (row.assignments ?? [])
      .map((assignment) => {
        const table = one(assignment?.table)
        return table?.name || (table?.table_number ? `Table ${table.table_number}` : null)
      })
      .filter((name): name is string => Boolean(name)),
  }
}

function mapEventBooking(row: EventBookingRow): CustomerEventBooking {
  const event = one(row.event)
  const category = one(event?.category)
  return {
    id: row.id,
    eventId: row.event_id || null,
    status: row.status || null,
    seats: row.seats ?? null,
    isReminderOnly: row.is_reminder_only ?? null,
    createdAt: row.created_at || null,
    event: event
      ? {
          id: event.id,
          name: event.name,
          date: event.date || null,
          time: event.time || null,
          eventStatus: event.event_status || null,
          categoryName: category?.name ?? null,
        }
      : null,
  }
}

function mapPrivateBooking(row: PrivateBookingRow, source: string | null): CustomerPrivateBooking {
  return {
    id: row.id,
    eventDate: row.event_date || null,
    startTime: row.start_time || null,
    status: row.status || null,
    eventType: row.event_type || null,
    guestCount: row.guest_count ?? null,
    totalAmount: row.total_amount ?? null,
    calculatedTotal: row.calculated_total ?? null,
    grossTotal: row.gross_total ?? null,
    source,
    createdAt: row.created_at || null,
  }
}

function mapParkingBooking(row: ParkingBookingRow): CustomerParkingBooking {
  return {
    id: row.id,
    reference: row.reference || null,
    startAt: row.start_at || null,
    endAt: row.end_at || null,
    status: row.status || null,
    paymentStatus: row.payment_status || null,
    vehicleRegistration: row.vehicle_registration || null,
    createdAt: row.created_at || null,
  }
}

/**
 * Everything the customer page shows, read on the server in one round of parallel queries.
 *
 * Returns null when there is no such customer (the page shows its 404). Throws when the customer
 * itself cannot be read, so the route's error boundary offers a retry rather than claiming the
 * customer does not exist. A failed booking query is reported in `bookingLoad.errors` and shown
 * on the page, never as "no bookings".
 */
export async function loadCustomerDetail(
  customerId: string,
  options: { permissions: CustomerPagePermissions; showAllBookings: boolean }
): Promise<CustomerDetailPageData | null> {
  const { permissions, showAllBookings } = options
  const supabase = await createClient()
  const perTypeLimit = showAllBookings ? ALL_BOOKINGS_CAP : BOOKINGS_PER_TYPE

  const customerPromise: Promise<CustomerRow | null> = Promise.resolve(
    supabase
      .from('customers')
      .select(
        'id, first_name, last_name, email, mobile_number, created_at, sms_opt_in, sms_delivery_failures, last_sms_failure_reason, last_successful_sms_at, sms_deactivated_at, sms_deactivation_reason, whatsapp_opt_in, whatsapp_status, whatsapp_delivery_failures, last_whatsapp_failure_reason, last_successful_whatsapp_at, last_whatsapp_inbound_at, internal_notes, merged_into_customer_id'
      )
      .eq('id', customerId)
      .maybeSingle()
  ).then(({ data, error }: { data: CustomerRow | null; error: QueryError | null }) => {
    if (error) {
      // A malformed id is a missing customer, not a fault.
      if (error.code === '22P02') return null
      throw new Error(`Failed to load customer: ${error.message}`)
    }
    return data
  })

  // These wait only for the customer row, not for the rest of the page.
  const smsStatsPromise: Promise<SmsStatsSummary | null> = customerPromise.then(async (row) => {
    if (!row) return null
    try {
      const result = await MessageService.getCustomerSmsStats(customerId, smsStateOf(row))
      return {
        totalMessages: result.stats.totalMessages,
        deliveredMessages: result.stats.deliveredMessages,
        failedMessages: result.stats.failedMessages,
        deliveryRate: result.stats.deliveryRate,
      }
    } catch (error) {
      logger.error('Failed to load customer SMS stats', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { customerId },
      })
      return null
    }
  })

  const emailBlockPromise: Promise<CustomerEmailBlock | null> = customerPromise.then(async (row) => {
    // The Contact Preferences card shows the email state, so it loads with the page. A role
    // without view_contact_preferences is shown no email line and nothing is read for it.
    if (!row?.email || !permissions.canViewContactPreferences) return null
    try {
      const result = await getCustomerEmailBlock(customerId)
      return result.block ?? null
    } catch {
      return null
    }
  })

  const mergedIntoPromise: Promise<MergedIntoCustomer | null> = customerPromise.then(async (row) => {
    if (!row?.merged_into_customer_id) return null
    const { data } = await supabase
      .from('customers')
      .select('id, first_name, last_name')
      .eq('id', row.merged_into_customer_id)
      .maybeSingle()
    const target = data as { id: string; first_name: string | null; last_name: string | null } | null
    if (!target) return { id: row.merged_into_customer_id, name: 'another customer' }
    return {
      id: target.id,
      name: [target.first_name, target.last_name].filter(Boolean).join(' ') || 'another customer',
    }
  })

  const [
    customerRow,
    tableResult,
    eventResult,
    privateResult,
    privateSourceResult,
    parkingResult,
    categoryResult,
    smsStats,
    labelAssignmentsResult,
    labelsResult,
    consentResult,
    emailBlock,
    mergedInto,
  ] = await Promise.all([
    customerPromise,
    supabase
      .from('table_bookings')
      .select(
        'id, booking_reference, booking_date, booking_time, start_datetime, party_size, booking_type, booking_purpose, status, source, created_at, high_chair_count, is_outside_seating, event_booking_id, assignments:booking_table_assignments(table:tables!booking_table_assignments_table_id_fkey(name, table_number))',
        { count: 'exact' }
      )
      .eq('customer_id', customerId)
      .order('start_datetime', { ascending: false, nullsFirst: false })
      .order('booking_date', { ascending: false })
      .order('booking_time', { ascending: false })
      .limit(perTypeLimit) as unknown as Promise<ListResult<TableBookingRow>>,
    supabase
      .from('bookings')
      .select(
        'id, event_id, status, seats, is_reminder_only, created_at, event:events(id, name, date, time, event_status, category:event_categories(id, name))',
        { count: 'exact' }
      )
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false })
      .limit(perTypeLimit) as unknown as Promise<ListResult<EventBookingRow>>,
    // The VAT-inclusive totals live on the view, so the money comes from there in the first
    // read. The view has no `source`; that comes from the table in the same round, with the
    // same order and limit, and is matched by id.
    supabase
      .from('private_bookings_with_details')
      .select(
        'id, event_date, start_time, status, event_type, guest_count, total_amount, calculated_total, gross_total, created_at',
        { count: 'exact' }
      )
      .eq('customer_id', customerId)
      .order('event_date', { ascending: false })
      .order('start_time', { ascending: false })
      .order('id', { ascending: true })
      .limit(perTypeLimit) as unknown as Promise<ListResult<PrivateBookingRow>>,
    supabase
      .from('private_bookings')
      .select('id, source')
      .eq('customer_id', customerId)
      .order('event_date', { ascending: false })
      .order('start_time', { ascending: false })
      .order('id', { ascending: true })
      .limit(perTypeLimit) as unknown as Promise<ListResult<{ id: string; source: string | null }>>,
    supabase
      .from('parking_bookings')
      .select('id, reference, start_at, end_at, status, payment_status, vehicle_registration, created_at', {
        count: 'exact',
      })
      .eq('customer_id', customerId)
      .order('start_at', { ascending: false })
      .limit(perTypeLimit) as unknown as Promise<ListResult<ParkingBookingRow>>,
    supabase
      .from('customer_category_stats')
      .select('category_id, times_attended, event_category:event_categories(id, name)')
      .eq('customer_id', customerId)
      .order('times_attended', { ascending: false })
      .limit(50) as unknown as Promise<ListResult<CategoryStatRow>>,
    smsStatsPromise,
    getCustomerLabelAssignments(customerId),
    // The full label list only feeds the editor.
    permissions.canEditLabels ? getCustomerLabels() : Promise.resolve({ data: [] as CustomerLabel[] }),
    permissions.canViewConsentAudit
      ? getCustomerConsentAudit(customerId)
      : Promise.resolve({ data: [] as ConsentRow[] }),
    emailBlockPromise,
    mergedIntoPromise,
  ])

  if (!customerRow) return null

  const errors: string[] = []
  function rowsOf<T>(result: ListResult<T>, label: string): T[] {
    if (result.error) {
      logger.error(`Failed to load customer ${label}`, {
        error: new Error(result.error.message),
        metadata: { customerId },
      })
      errors.push(label)
      return []
    }
    return result.data ?? []
  }

  const tableBookings = rowsOf(tableResult, 'table bookings').map(mapTableBooking)
  const eventBookings = rowsOf(eventResult, 'event bookings').map(mapEventBooking)
  const privateRows = rowsOf(privateResult, 'private bookings')
  const sourceById = new Map(
    (privateSourceResult.error ? [] : privateSourceResult.data ?? []).map((row) => [row.id, row.source])
  )
  const privateBookings = privateRows.map((row) => mapPrivateBooking(row, sourceById.get(row.id) ?? null))
  const parkingBookings = rowsOf(parkingResult, 'parking bookings').map(mapParkingBooking)

  let categoryPreferences: CategoryPreference[] = []
  if (categoryResult.error) {
    logger.error('Failed to load customer category preferences', {
      error: new Error(categoryResult.error.message),
      metadata: { customerId },
    })
  } else {
    categoryPreferences = (categoryResult.data ?? []).map((row) => ({
      categoryId: row.category_id,
      categoryName: one(row.event_category)?.name || 'Uncategorised',
      timesAttended: row.times_attended ?? 0,
    }))
  }

  const labelErrors = [labelAssignmentsResult.error, 'error' in labelsResult ? labelsResult.error : undefined]
    .filter((value): value is string => Boolean(value))

  let consentAudit: ConsentAuditEntry[] = []
  let consentAuditError: string | null = null
  if ('error' in consentResult && consentResult.error) {
    consentAuditError = consentResult.error
  } else if ('data' in consentResult) {
    consentAudit = ((consentResult.data ?? []) as ConsentRow[]).slice(0, CONSENT_AUDIT_SHOWN).map((row) => ({
      id: row.id,
      capturedAt: row.captured_at,
      channel: row.channel,
      purpose: row.purpose,
      status: row.status,
      source: row.source,
      captureMethod: row.capture_method,
      consentTextVersion: row.consent_text_version,
    }))
  }

  const countOf = (result: ListResult<unknown>): number | null =>
    result.error ? null : typeof result.count === 'number' ? result.count : null

  return {
    customer: mapCustomer(customerRow),
    mergedInto,
    bookings: { table: tableBookings, event: eventBookings, private: privateBookings, parking: parkingBookings },
    bookingLoad: {
      showingAll: showAllBookings,
      perTypeLimit,
      loaded: {
        table: tableBookings.length,
        event: eventBookings.length,
        private: privateBookings.length,
        parking: parkingBookings.length,
      },
      total: {
        table: countOf(tableResult),
        event: countOf(eventResult),
        private: countOf(privateResult),
        parking: countOf(parkingResult),
      },
      errors,
    },
    categoryPreferences,
    smsStats,
    labelAssignments: labelAssignmentsResult.data ?? [],
    availableLabels: labelsResult.data ?? [],
    labelsError: labelErrors[0] ?? null,
    consentAudit,
    consentAuditError,
    emailBlock,
  }
}
