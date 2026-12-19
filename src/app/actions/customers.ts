'use server'

import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath, revalidateTag } from 'next/cache'
import { logAuditEvent } from './audit'
import { customerSchema } from '@/lib/validation'
import { checkUserPermission } from './rbac'
import type { User as SupabaseUser } from '@supabase/supabase-js'
import { CustomerService } from '@/services/customers'
import type { CreateCustomerInput } from '@/types/customers'
import type { Customer } from '@/types/database'
import { readBulkCustomerLabels } from '@/lib/customers/bulk-labels'
import { MessageService } from '@/services/messages'
import { logger } from '@/lib/logger'
import type { CustomerLabelAssignment } from './customer-labels'
import { sendBulkSms } from '@/lib/sms/bulk'
import { ConsentService } from '@/services/consent'
import { generatePhoneVariants } from '@/lib/utils'
import { fetchAllRows, type PagedReadResult } from '@/lib/supabase/paged-read'
import {
  copyCustomerContactToBookings,
  findUpcomingBookingsWithOldContact,
  type BookingContactOffer,
} from '@/services/private-bookings/contact-sync'

// ---------------------------------------------------------------------------
// Customer list filtering and search
// ---------------------------------------------------------------------------

/**
 * sms_status has three values, not two. The list used to split on
 * `!= 'opted_out'` versus `= 'opted_out'`, which put the 266 customers whose
 * number Twilio deactivated into the "SMS Active" bucket and left the
 * Deactivated tab showing only the 62 explicit opt-outs. Neither tab told the
 * truth about who can actually be texted.
 */
const SMS_ACTIVE_STATUSES = ['active'] as const
const SMS_DEACTIVATED_STATUSES = ['opted_out', 'sms_deactivated'] as const

/**
 * The list has three tabs, so it needs three filter states. It previously took a
 * single boolean, and the All and SMS Active tabs both sent `false`, so "All"
 * silently hid every deactivated and opted-out customer.
 */
export type CustomerSmsFilter = 'all' | 'active' | 'deactivated'

/**
 * PostgREST splits an .or() filter on commas and gives `(`, `)` and `.` meaning,
 * so a raw search term was both a broken-query risk and a filter-injection one:
 * typing a comma silently produced a malformed filter. Quoting the value and
 * escaping what PostgREST treats as special inside quotes makes the term inert.
 */
function quoteOrFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Search across name, email and phone.
 *
 * Numbers are stored E.164 (+447...), so a staff member typing a number the way
 * a customer says it (07...) matched nothing at all. generatePhoneVariants is
 * the same helper the rest of the app uses for phone matching.
 */
function buildCustomerSearchFilter(rawTerm: string): string {
  const clauses = [
    `first_name.ilike.${quoteOrFilterValue(`%${rawTerm}%`)}`,
    `last_name.ilike.${quoteOrFilterValue(`%${rawTerm}%`)}`,
    `email.ilike.${quoteOrFilterValue(`%${rawTerm}%`)}`,
    `mobile_number.ilike.${quoteOrFilterValue(`%${rawTerm}%`)}`,
  ]

  // Only worth generating variants when the term looks like a phone number.
  if (/[0-9]/.test(rawTerm) && rawTerm.replace(/[^0-9]/g, '').length >= 5) {
    for (const variant of generatePhoneVariants(rawTerm)) {
      clauses.push(`mobile_number.ilike.${quoteOrFilterValue(`%${variant}%`)}`)
    }
  }

  return Array.from(new Set(clauses)).join(',')
}

// ---------------------------------------------------------------------------
// Customer list query types
// ---------------------------------------------------------------------------

export interface CustomerCategoryStats {
  customer_id: string
  category_id: string
  times_attended: number
  last_attended_date: string
  event_categories: {
    id: string
    name: string
  }
}

type CustomerCategoryStatsQueryRow = {
  customer_id: string
  category_id: string
  times_attended: number
  last_attended_date: string
  event_categories: { id: string; name: string } | { id: string; name: string }[]
}

export interface CustomerListResult {
  customers: Customer[]
  totalCount: number
  /** null when the caller asked for no tab counts (a plain page change keeps the ones it holds). */
  smsActiveCount: number | null
  smsDeactivatedCount: number | null
  customerPreferences: Record<string, CustomerCategoryStats[]>
  customerLabels: Record<string, CustomerLabelAssignment[]>
  unreadCounts: Record<string, number>
  error?: string
}

const CUSTOMER_LIST_SELECT =
  'id, first_name, last_name, mobile_number, email, sms_opt_in, sms_status, created_at'

/**
 * Server-side customer list fetch with enrichment data (preferences, labels,
 * unread message counts). Used by the Customers page Server Component for the
 * first render, so there is no skeleton flash on first visit, and by the list
 * when staff page, search or filter.
 *
 * The SMS Active and SMS Deactivated tab counts do not depend on the page, so a
 * caller that already holds them for the same search and filter passes
 * `includeTabCounts: false` and gets null for both, saving two full counts.
 * Left out, it defaults to true.
 */
export async function getCustomerList(params: {
  page: number
  pageSize: number
  searchTerm: string
  smsFilter: CustomerSmsFilter
  includeTabCounts?: boolean
}): Promise<CustomerListResult> {
  const { page, pageSize, searchTerm, smsFilter } = params
  const includeTabCounts = params.includeTabCounts ?? true

  // Both checks run together. The unread badges need messages:view, which the
  // exported getUnreadMessageCounts used to check on its own after the list loaded.
  const [hasViewPermission, canViewMessages] = await Promise.all([
    checkUserPermission('customers', 'view'),
    checkUserPermission('messages', 'view').catch(() => false),
  ])
  if (!hasViewPermission) {
    return {
      customers: [],
      totalCount: 0,
      smsActiveCount: 0,
      smsDeactivatedCount: 0,
      customerPreferences: {},
      customerLabels: {},
      unreadCounts: {},
      error: 'Insufficient permissions'
    }
  }

  const supabase = await createClient()

  // Walk-in and anonymised placeholders are not people to list or count (BK-082).
  // The total for the selected tab comes from the data query itself (count: 'exact'
  // on the same filters), so only the two tab counts are separate requests.
  let smsActiveCountQuery = supabase
    .from('customers')
    .select('id', { count: 'exact', head: true })
    .eq('is_placeholder', false)
    .in('sms_status', SMS_ACTIVE_STATUSES)

  let smsDeactivatedCountQuery = supabase
    .from('customers')
    .select('id', { count: 'exact', head: true })
    .eq('is_placeholder', false)
    .in('sms_status', SMS_DEACTIVATED_STATUSES)

  // Build the data query. first_name alone is not a stable sort: names repeat,
  // and PostgREST gives no guaranteed order within a tie, so rows could appear
  // twice or not at all as you paged. id breaks the tie deterministically.
  let dataQuery = supabase
    .from('customers')
    .select(CUSTOMER_LIST_SELECT, { count: 'exact' })
    .eq('is_placeholder', false)
    .order('first_name', { ascending: true })
    .order('last_name', { ascending: true })
    .order('id', { ascending: true })

  // Apply SMS filter. 'all' deliberately applies none, so the All tab shows
  // every customer rather than only the textable ones.
  if (smsFilter === 'deactivated') {
    dataQuery = dataQuery.in('sms_status', SMS_DEACTIVATED_STATUSES)
  } else if (smsFilter === 'active') {
    dataQuery = dataQuery.in('sms_status', SMS_ACTIVE_STATUSES)
  }

  // Apply search filter across name, phone, and email
  if (searchTerm.trim()) {
    const searchFilter = buildCustomerSearchFilter(searchTerm.trim())
    smsActiveCountQuery = smsActiveCountQuery.or(searchFilter)
    smsDeactivatedCountQuery = smsDeactivatedCountQuery.or(searchFilter)
    dataQuery = dataQuery.or(searchFilter)
  }

  // Apply pagination
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  dataQuery = dataQuery.range(from, to)

  // Run the tab counts (when wanted) and the data in parallel
  const skippedCount = { count: null, error: null } as const
  const [
    { count: smsActiveCount, error: smsActiveCountError },
    { count: smsDeactivatedCount, error: smsDeactivatedCountError },
    { data: rows, count, error: dataError }
  ] = await Promise.all([
    includeTabCounts ? smsActiveCountQuery : skippedCount,
    includeTabCounts ? smsDeactivatedCountQuery : skippedCount,
    dataQuery,
  ])

  // A page past the end (a saved URL after the list shrank) is not a failure. With
  // count: 'exact' PostgREST answers 416 (PGRST103) instead of an empty page, so count the
  // same filters on their own and return an empty page with the real total, as before.
  let rangeTotal: number | null = null
  if (dataError && (dataError as { code?: string }).code === 'PGRST103') {
    let totalQuery = supabase
      .from('customers')
      .select('id', { count: 'exact', head: true })
      .eq('is_placeholder', false)
    if (smsFilter === 'deactivated') {
      totalQuery = totalQuery.in('sms_status', SMS_DEACTIVATED_STATUSES)
    } else if (smsFilter === 'active') {
      totalQuery = totalQuery.in('sms_status', SMS_ACTIVE_STATUSES)
    }
    if (searchTerm.trim()) {
      totalQuery = totalQuery.or(buildCustomerSearchFilter(searchTerm.trim()))
    }
    const { count: fallbackCount, error: fallbackError } = await totalQuery
    if (!fallbackError) {
      rangeTotal = fallbackCount ?? 0
    }
  }

  if (smsActiveCountError || smsDeactivatedCountError || (dataError && rangeTotal === null)) {
    console.error('Error fetching customer list:', smsActiveCountError ?? smsDeactivatedCountError ?? dataError)
    return {
      customers: [],
      totalCount: 0,
      smsActiveCount: 0,
      smsDeactivatedCount: 0,
      customerPreferences: {},
      customerLabels: {},
      unreadCounts: {},
      error: 'Failed to load customers'
    }
  }

  const customers = (rangeTotal === null ? rows ?? [] : []) as Customer[]
  const totalCount = rangeTotal ?? count ?? 0

  if (customers.length === 0) {
    return {
      customers: [],
      totalCount,
      smsActiveCount: includeTabCounts ? smsActiveCount ?? 0 : null,
      smsDeactivatedCount: includeTabCounts ? smsDeactivatedCount ?? 0 : null,
      customerPreferences: {},
      customerLabels: {},
      unreadCounts: {}
    }
  }

  // Enrich with preferences, labels, and unread counts in parallel
  const customerIds = customers.map(c => c.id)

  const [statsResult, labelResult, unreadResult] = await Promise.all([
    supabase
      .from('customer_category_stats')
      .select(
        `customer_id, category_id, times_attended, last_attended_date, event_categories!inner(id, name)`
      )
      .in('customer_id', customerIds)
      .order('times_attended', { ascending: false }),
    // customers:view was checked above, so the labels are read directly rather than
    // through the exported getBulkCustomerLabels action, which would check it again.
    readBulkCustomerLabels(supabase, customerIds).catch((error: unknown) => {
      console.error('Error in getBulkCustomerLabels:', error)
      return { assignments: undefined }
    }),
    // Same for the unread badges: messages:view was checked above, and without it
    // the list shows none, exactly as getUnreadMessageCounts returned {}.
    canViewMessages
      ? MessageService.getUnreadCounts(customerIds).catch((error: unknown) => {
          logger.error('Error fetching unread counts', {
            error: error instanceof Error ? error : new Error(String(error)),
          })
          return {}
        })
      : Promise.resolve({})
  ])

  // Process category stats
  const customerPreferences: Record<string, CustomerCategoryStats[]> = {}
  if (!statsResult.error && statsResult.data) {
    ;(statsResult.data as CustomerCategoryStatsQueryRow[]).forEach(stat => {
      if (!customerPreferences[stat.customer_id]) {
        customerPreferences[stat.customer_id] = []
      }
      customerPreferences[stat.customer_id].push({
        customer_id: stat.customer_id,
        category_id: stat.category_id,
        times_attended: stat.times_attended,
        last_attended_date: stat.last_attended_date,
        event_categories: Array.isArray(stat.event_categories)
          ? stat.event_categories[0]
          : stat.event_categories
      })
    })
  }

  // Process labels
  const customerLabels: Record<string, CustomerLabelAssignment[]> =
    labelResult.assignments ?? {}

  // Process unread counts
  const unreadCounts: Record<string, number> =
    unreadResult && typeof unreadResult === 'object'
      ? (unreadResult as Record<string, number>)
      : {}

  return {
    customers,
    totalCount,
    smsActiveCount: includeTabCounts ? smsActiveCount ?? 0 : null,
    smsDeactivatedCount: includeTabCounts ? smsDeactivatedCount ?? 0 : null,
    customerPreferences,
    customerLabels,
    unreadCounts
  }
}

type ManageContext =
  | { error: string }
  | {
      supabase: Awaited<ReturnType<typeof createClient>>
      user: SupabaseUser
    }

async function requireCustomerManageContext(): Promise<ManageContext> {
  const supabase = await createClient()
  const { user, error: authError } = await getCurrentUser()

  if (authError || !user) {
    return { error: 'Unauthorized' }
  }

  const canManage = await checkUserPermission('customers', 'manage', user.id)
  if (!canManage) {
    return { error: 'Insufficient permissions' }
  }

  return { supabase, user }
}

export async function createCustomer(formData: FormData) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { user } = context

    const defaultCountryCode =
      (formData.get('default_country_code') as string | null)?.trim() || undefined

    const rawData = {
      first_name: (formData.get('first_name') as string | null)?.trim() || undefined,
      last_name: (formData.get('last_name') as string | null)?.trim() || undefined,
      mobile_number: (formData.get('mobile_number') as string | null)?.trim() || undefined,
      email: (formData.get('email') as string | null)?.trim() || undefined,
      sms_opt_in: true
    }

    const validationResult = customerSchema.safeParse(rawData)
    if (!validationResult.success) {
      return { error: validationResult.error.errors[0].message }
    }

    const customer = await CustomerService.createCustomer({
      ...validationResult.data,
      sms_opt_in: true,
      mobile_number: validationResult.data.mobile_number!, // Schema ensures this if valid
      default_country_code: defaultCountryCode
    })

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'create',
      resource_type: 'customer',
      resource_id: customer.id,
      operation_status: 'success',
      new_values: customer
    })

    revalidatePath('/customers')
    revalidateTag('dashboard', { expire: 0 })
    return { success: true, data: customer }
  } catch (error) {
    console.error('Unexpected error creating customer:', error)
    const message = error instanceof Error ? error.message : 'An unexpected error occurred'
    return { error: message }
  }
}

export async function updateCustomer(id: string, formData: FormData) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { user } = context

    const defaultCountryCode =
      (formData.get('default_country_code') as string | null)?.trim() || undefined

    const serviceSmsPreference = formData.get('sms_opt_in')

    // An absent email key means "not edited"; a key present but blank means the
    // user cleared it. Collapsing both to undefined made updateCustomer skip the
    // field, so clearing an address left the old one in place while the UI
    // reported success.
    const rawEmail = formData.get('email')
    const emailWasSubmitted = rawEmail !== null
    const submittedEmail = typeof rawEmail === 'string' ? rawEmail.trim() : ''

    const rawData = {
      first_name: (formData.get('first_name') as string | null)?.trim() || undefined,
      last_name: (formData.get('last_name') as string | null)?.trim() || undefined,
      mobile_number: (formData.get('mobile_number') as string | null)?.trim() || undefined,
      email: submittedEmail || undefined,
      sms_opt_in: false
    }

    const validationResult = customerSchema.safeParse(rawData)
    if (!validationResult.success) {
      return { error: validationResult.error.errors[0].message }
    }

    if (serviceSmsPreference === 'on' || serviceSmsPreference === 'off') {
      const canManageContactPreferences = await checkUserPermission('customers', 'manage_contact_preferences', user.id)
      if (!canManageContactPreferences) {
        return { error: 'Insufficient permissions to update contact preferences' }
      }
    }

    // BK-163: what the customer's phone and email were, so the upcoming private hires still
    // carrying them can be offered an update once this saves.
    const { data: before } = await createAdminClient()
      .from('customers')
      .select('mobile_e164, mobile_number, email')
      .eq('id', id)
      .maybeSingle()

    const customer = await CustomerService.updateCustomer(id, {
      ...validationResult.data,
      // An empty string reaches sanitizeEmail and becomes NULL, which is how a
      // cleared address is actually removed.
      email: emailWasSubmitted ? submittedEmail : validationResult.data.email,
      sms_opt_in: undefined,
      mobile_number: validationResult.data.mobile_number!,
      default_country_code: defaultCountryCode
    })

    if (serviceSmsPreference === 'on' || serviceSmsPreference === 'off') {
      await ConsentService.toggleSmsServiceOptIn(id, serviceSmsPreference === 'on', user.id)
    }

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'customer',
      resource_id: id,
      operation_status: 'success',
      new_values: customer
    })

    revalidatePath('/customers')
    revalidatePath(`/customers/${id}`)
    revalidateTag('dashboard', { expire: 0 })

    // Never fails the save: the customer is already updated.
    let privateBookingsWithOldContact: BookingContactOffer[] = []
    try {
      if (before) {
        privateBookingsWithOldContact = await findUpcomingBookingsWithOldContact(
          id,
          { phone: (before.mobile_e164 as string | null) || (before.mobile_number as string | null), email: before.email as string | null },
          {
            phone: (customer as { mobile_e164?: string | null; mobile_number?: string | null }).mobile_e164
              || (customer as { mobile_number?: string | null }).mobile_number
              || null,
            email: (customer as { email?: string | null }).email ?? null,
          },
        )
      }
    } catch (lookupError) {
      console.error('Could not check the customer\'s upcoming private bookings for old contact details:', lookupError)
    }
    return { success: true, data: customer, privateBookingsWithOldContact }
  } catch (error) {
    console.error('Unexpected error updating customer:', error)
    const message = error instanceof Error ? error.message : 'An unexpected error occurred'
    return { error: message }
  }
}

/**
 * Copy a customer's current phone and email onto the upcoming private hires that still carry the
 * old ones (BK-163). Staff are offered this after changing the customer; nothing runs without it.
 */
export async function updateUpcomingPrivateBookingContacts(
  customerId: string,
  offers: BookingContactOffer[],
): Promise<{ success?: boolean; error?: string; updated?: number }> {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) return { error: context.error }
    const canEditBookings = await checkUserPermission('private_bookings', 'edit', context.user.id)
      || await checkUserPermission('private_bookings', 'manage', context.user.id)
    if (!canEditBookings) return { error: 'You do not have permission to update private bookings' }
    // Only well-formed offers, and only the two contact fields: the browser sends these back.
    const clean = (Array.isArray(offers) ? offers : [])
      .filter((offer): offer is BookingContactOffer => typeof offer?.bookingId === 'string' && Array.isArray(offer.fields))
      .map((offer) => ({
        bookingId: offer.bookingId,
        fields: offer.fields.filter((field) => field === 'contact_phone' || field === 'contact_email'),
      }))
      .filter((offer) => offer.fields.length > 0)
      .slice(0, 50)
    const ids = clean.map((offer) => offer.bookingId)
    const { updated } = await copyCustomerContactToBookings({ customerId, offers: clean, performedBy: context.user.id })
    await logAuditEvent({
      user_id: context.user.id,
      user_email: context.user.email,
      operation_type: 'update',
      resource_type: 'customer',
      resource_id: customerId,
      operation_status: 'success',
      additional_info: { action: 'private_booking_contacts_updated', booking_ids: ids, updated },
    })
    revalidatePath('/private-bookings')
    revalidatePath(`/customers/${customerId}`)
    return { success: true, updated }
  } catch (error) {
    console.error('Unexpected error updating private booking contacts:', error)
    return { error: error instanceof Error ? error.message : 'An unexpected error occurred' }
  }
}

export async function deleteCustomer(id: string) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { user } = context

    // Anonymises rather than wipes, and refuses while the customer has bookings coming up (BK-161).
    const result = await CustomerService.deleteCustomer(id)

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'delete',
      resource_type: 'customer',
      resource_id: id,
      operation_status: 'success',
      // The record is anonymised, so the audit row must not become the last copy of the guest's
      // name, phone and email. The id says which record it was; the counts say what was cleared.
      old_values: { id },
      additional_info: {
        anonymised: true,
        rows_scrubbed: result.counts,
        rows_left_unscrubbed: result.unscrubbedRows,
        incomplete: result.incomplete
      }
    })

    revalidatePath('/customers')
    revalidatePath(`/customers/${id}`)
    revalidateTag('dashboard', { expire: 0 })
    return { success: true, message: result.message, incomplete: result.incomplete }
  } catch (error) {
    console.error('Unexpected error deleting customer:', error)
    const message = error instanceof Error ? error.message : 'An unexpected error occurred'
    return { error: message }
  }
}

interface ImportCustomerInput {
  first_name: string
  last_name?: string
  mobile_number: string
  email?: string
}

export async function importCustomers(entries: ImportCustomerInput[]) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { user } = context

    const serviceInput: CreateCustomerInput[] = entries.map(e => ({
      first_name: e.first_name,
      last_name: e.last_name,
      mobile_number: e.mobile_number,
      email: e.email,
      sms_opt_in: true
    }))

    const result = await CustomerService.importCustomers(serviceInput)

    if (result.created.length > 0) {
      await logAuditEvent({
        user_id: user.id,
        user_email: user.email,
        operation_type: 'bulk_create',
        resource_type: 'customer',
        operation_status: 'success',
        additional_info: {
          total_received: entries.length,
          created: result.created.length,
          skipped_invalid: result.skippedInvalid,
          skipped_duplicate_in_file: result.skippedDuplicates,
          skipped_existing: result.skippedExisting
        }
      })
    }

    revalidatePath('/customers')
    revalidateTag('dashboard', { expire: 0 })

    return {
      success: true,
      created: result.created.length,
      skippedInvalid: result.skippedInvalid,
      skippedDuplicateInFile: result.skippedDuplicates,
      skippedExisting: result.skippedExisting
    }
  } catch (error) {
    console.error('Unexpected error importing customers:', error)
    const message = error instanceof Error ? error.message : 'An unexpected error occurred'
    return { error: message }
  }
}

// L3 fix: destructure supabase from context instead of creating a second client with createClient()
export async function updateCustomerNotes(id: string, notes: string) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { supabase, user } = context

    const { error } = await supabase
      .from('customers')
      .update({ internal_notes: notes.trim() || null })
      .eq('id', id)

    if (error) {
      console.error('Error updating customer notes:', error)
      return { error: 'Failed to save notes' }
    }

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'customer',
      resource_id: id,
      operation_status: 'success',
    })

    revalidatePath(`/customers/${id}`)
    return { success: true }
  } catch (error) {
    console.error('Unexpected error updating customer notes:', error)
    return { error: 'Failed to save notes' }
  }
}

// ---------------------------------------------------------------------------
// Win-Back Campaign
// ---------------------------------------------------------------------------

/**
 * PostgREST's generated types describe an embed as an array even where the relation is to-one,
 * so an embedded `customer:customers!inner(...)` row never matches the shape the audience
 * filter reads. The row shape is asserted at the read; the filter still handles both shapes at
 * runtime.
 */
function asScoreRows<T>(builder: unknown): PromiseLike<PagedReadResult<T>> {
  return builder as PromiseLike<PagedReadResult<T>>
}

export interface WinBackCampaignParams {
  /** Send to customers with no booking in this many months (e.g. 3, 6, 12) */
  inactiveSinceMonths: number
  /** SMS message text. Max 160 characters. */
  message: string
  /** If true, return the count of eligible customers without sending. */
  dryRun?: boolean
}

export interface WinBackCampaignResult {
  success?: boolean
  error?: string
  /** Number of eligible customers (returned by both dryRun and live runs) */
  count?: number
  /** Number of messages actually dispatched (live runs only) */
  sent?: number
  /** Number of messages skipped or suppressed (live runs only) */
  skipped?: number
}

/**
 * Manual bulk-SMS win-back campaign.
 * Finds customers who opted in to SMS and to marketing SMS, are not blocked by
 * `sms_status`, have a mobile number, and whose most recent booking (per
 * `customer_scores.last_booking_date`) is older than `inactiveSinceMonths`
 * months ago. Sends the supplied message via the shared
 * `sendBulkSms` helper so every send passes through the full safety pipeline
 * (opt-in enforcement, quiet hours, rate limits, deduplication).
 *
 * Requires the `customers.manage` permission.
 */
export async function sendWinBackCampaign(
  params: WinBackCampaignParams
): Promise<WinBackCampaignResult> {
  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return { error: 'Unauthorized' }
    }

    const canManage = await checkUserPermission('customers', 'manage', user.id)
    if (!canManage) {
      return { error: 'Insufficient permissions' }
    }

    const { inactiveSinceMonths, message, dryRun = false } = params

    if (
      !Number.isInteger(inactiveSinceMonths) ||
      inactiveSinceMonths < 1 ||
      inactiveSinceMonths > 24
    ) {
      return { error: 'inactiveSinceMonths must be a whole number between 1 and 24' }
    }

    const trimmedMessage = message?.trim()
    if (!trimmedMessage) {
      return { error: 'Message is required' }
    }
    if (trimmedMessage.length > 160) {
      return { error: 'Message must be 160 characters or fewer' }
    }

    // Compute the cutoff date: customers whose last_booking_date is before this date
    // are considered inactive.
    const cutoffDate = new Date()
    cutoffDate.setMonth(cutoffDate.getMonth() - inactiveSinceMonths)
    const cutoffIso = cutoffDate.toISOString().slice(0, 10)

    // Use admin client for the cross-table query so RLS doesn't block the join.
    const admin = createAdminClient()

    // Find customers who:
    //   1. Pass every consent check sendBulkSms applies (see the filter below)
    //   2. Have a usable mobile number
    //   3. Have a customer_scores row with last_booking_date older than the cutoff
    //      (or have a score row with null last_booking_date, meaning they have never booked)
    // We join via customer_scores to avoid a slow full-table subquery on private_bookings.
    type CustomerRelation = {
      id: string
      first_name: string
      mobile_number: string | null
      mobile_e164: string | null
      sms_opt_in: boolean | null
      marketing_sms_opt_in: boolean | null
      sms_status: string | null
    }
    type ScoreRow = {
      customer_id: string
      last_booking_date: string | null
      customer: CustomerRelation | CustomerRelation[] | null
    }

    // The read pages. Supabase caps a request at 1,000 rows and reports no error when it
    // truncates, and this filter already matched 997 rows at the 1-month setting, so both the
    // preview count staff approve and the list that gets texted were about to start losing
    // people at random. Ordered by customer_id so the pages neither overlap nor skip.
    let scoreRows: ScoreRow[]
    try {
      scoreRows = await fetchAllRows<ScoreRow>(
        (from, to) =>
          asScoreRows<ScoreRow>(
            admin
              .from('customer_scores')
              .select(
                `
                  customer_id,
                  last_booking_date,
                  customer:customers!inner(
                    id,
                    first_name,
                    mobile_number,
                    mobile_e164,
                    sms_opt_in,
                    marketing_sms_opt_in,
                    sms_status
                  )
                `
              )
              .or(`last_booking_date.is.null,last_booking_date.lt.${cutoffIso}`)
              .order('customer_id')
              .range(from, to)
          ),
        { label: 'win-back inactive customers' }
      )
    } catch (fetchError) {
      console.error('[WinBackCampaign] Error fetching inactive customers:', fetchError)
      return { error: 'Failed to fetch inactive customers' }
    }

    // Apply exactly the consent checks sendBulkSms applies, so the dry-run count
    // staff see is the number of people who will actually be messaged. Before
    // this, the preview only checked sms_opt_in and a phone number, while the
    // send also demands marketing consent and an active sms_status, so the
    // preview overstated the audience.
    const eligible = scoreRows.filter((row: ScoreRow) => {
      const customer = Array.isArray(row.customer)
        ? (row.customer[0] as CustomerRelation | undefined)
        : (row.customer as CustomerRelation | undefined)
      if (!customer) return false
      if (customer.sms_opt_in !== true) return false
      if (customer.marketing_sms_opt_in !== true) return false
      // sms_status is nullable on older rows; only an explicit non-active value blocks.
      const smsStatus = customer.sms_status ?? null
      if (smsStatus !== null && smsStatus !== 'active') return false
      const phone = customer.mobile_e164?.trim() || customer.mobile_number?.trim()
      return Boolean(phone)
    })

    const eligibleCount = eligible.length

    if (dryRun) {
      return { success: true, count: eligibleCount }
    }

    if (eligibleCount === 0) {
      return { success: true, count: 0, sent: 0, skipped: 0 }
    }

    const customerIds = eligible.map((row: ScoreRow) => {
      const customer = Array.isArray(row.customer)
        ? (row.customer[0] as CustomerRelation)
        : (row.customer as CustomerRelation)
      return customer.id
    })

    const bulkResult = await sendBulkSms({
      customerIds,
      message: trimmedMessage,
      bulkJobId: `win_back_${cutoffIso}_${Date.now()}`,
    })

    if (!bulkResult.success) {
      console.error('[WinBackCampaign] Bulk SMS failed:', bulkResult.error)
      return { error: bulkResult.error }
    }

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'win_back_campaign_sent',
      resource_type: 'customers',
      operation_status: 'success',
      additional_info: {
        inactive_since_months: inactiveSinceMonths,
        cutoff_date: cutoffIso,
        eligible_count: eligibleCount,
        sent: bulkResult.sent,
        failed: bulkResult.failed,
        message_preview: trimmedMessage.slice(0, 80),
      },
    })

    return {
      success: true,
      count: eligibleCount,
      sent: bulkResult.sent,
      skipped: bulkResult.failed,
    }
  } catch (error) {
    console.error('[WinBackCampaign] Unexpected error:', error)
    return { error: 'An unexpected error occurred' }
  }
}

async function deleteTestCustomers() {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { user } = context

    const result = await CustomerService.deleteTestCustomers()

    if (result.success && result.deletedCount > 0) {
      // Log the bulk operation
      await logAuditEvent({
        user_id: user.id,
        user_email: user.email,
        operation_type: 'bulk_delete',
        resource_type: 'customers',
        operation_status: result.failedCount ? 'failure' : 'success',
        additional_info: {
          total_deleted: result.deletedCount,
          failed_count: result.failedCount || 0,
          message: result.message
        }
      })

      // We don't log individual audits here to avoid spamming the log if thousands are deleted,
      // relying on the single bulk audit event.
      // If individual audits were needed, the service could return the list of deleted items to loop over.
    }

    revalidatePath('/customers')
    revalidateTag('dashboard', { expire: 0 })

    return result
  } catch (error) {
    console.error('Unexpected error deleting test customers:', error)
    const message = error instanceof Error ? error.message : 'An unexpected error occurred'
    return { error: message }
  }
}
