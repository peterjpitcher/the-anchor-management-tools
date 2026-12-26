'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath, revalidateTag } from 'next/cache'
import { logAuditEvent } from './audit'
import { customerSchema, optionalEmailSchema } from '@/lib/validation'
import { checkUserPermission } from './rbac'
import type { User as SupabaseUser } from '@supabase/supabase-js'
import { CustomerService } from '@/services/customers'
import type { CreateCustomerInput } from '@/types/customers'
import type { Customer } from '@/types/database'
import { readBulkCustomerLabels } from '@/lib/customers/bulk-labels'
import { MessageService } from '@/services/messages'
import { logger } from '@/lib/logger'
import type { CustomerLabelAssignment } from './customer-labels'
import {
  isEligibleForMarketingSms,
  MARKETING_SMS_ELIGIBILITY_COLUMNS,
  type MarketingSmsEligibilityFields,
} from '@/lib/sms/bulk'
import { buildBulkSmsDispatchKey } from '@/lib/sms/bulk-dispatch-key'
import { jobQueue } from '@/lib/unified-job-queue'
import { ConsentService } from '@/services/consent'
import { buildCustomerListSearchFilter } from '@/components/features/customers/customerSearchFilters'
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

const MAX_CUSTOMER_LIST_PAGE_SIZE = 100
const DEFAULT_CUSTOMER_LIST_PAGE_SIZE = 50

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
  // The page and size arrive from the URL and the browser, so clamp them: a page of 0 or
  // less asked for a negative range, and an unbounded size let one request read the whole book.
  const page = Number.isFinite(params.page) ? Math.max(1, Math.floor(params.page)) : 1
  const pageSize = Number.isFinite(params.pageSize)
    ? Math.min(MAX_CUSTOMER_LIST_PAGE_SIZE, Math.max(1, Math.floor(params.pageSize)))
    : DEFAULT_CUSTOMER_LIST_PAGE_SIZE
  const searchTerm = typeof params.searchTerm === 'string' ? params.searchTerm : ''
  const { smsFilter } = params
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
    const searchFilter = buildCustomerListSearchFilter(searchTerm.trim())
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
      totalQuery = totalQuery.or(buildCustomerListSearchFilter(searchTerm.trim()))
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
    readBulkCustomerLabels(supabase, customerIds).catch((error: unknown) => ({
      assignments: undefined,
      error: error instanceof Error ? error.message : String(error),
    })),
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

  // The page still renders without preferences or labels, but say so in the log rather than
  // quietly showing every customer as having none.
  if (statsResult.error) {
    logger.warn('Customer list loaded without category preferences', {
      metadata: { code: statsResult.error.code ?? null, message: statsResult.error.message },
    })
  }
  if (labelResult.error || !labelResult.assignments) {
    logger.warn('Customer list loaded without labels', {
      metadata: { error: labelResult.error ?? 'no label data returned' },
    })
  }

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

async function requireCustomerContext(action: 'manage' | 'delete'): Promise<ManageContext> {
  const supabase = await createClient()
  const { user, error: authError } = await getCurrentUser()

  if (authError || !user) {
    return { error: 'Unauthorized' }
  }

  const allowed = await checkUserPermission('customers', action, user.id)
  if (!allowed) {
    return { error: 'Insufficient permissions' }
  }

  return { supabase, user }
}

function requireCustomerManageContext(): Promise<ManageContext> {
  return requireCustomerContext('manage')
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
      default_country_code: defaultCountryCode,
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

    // An absent key means "not edited"; a key present but blank means the user cleared it.
    // Collapsing both to undefined made updateCustomer skip the field, so clearing an address
    // left the old one in place while the UI reported success.
    const readSubmitted = (key: string) => {
      const raw = formData.get(key)
      return { submitted: raw !== null, value: typeof raw === 'string' ? raw.trim() : '' }
    }
    const firstName = readSubmitted('first_name')
    const lastName = readSubmitted('last_name')
    const mobile = readSubmitted('mobile_number')
    const email = readSubmitted('email')

    // The column allows NULL, but every customer is created with a number and the SMS,
    // booking and duplicate checks all key on it, so it can be changed but not removed.
    // Blank used to be dropped silently and the old number kept while the save reported success.
    if (mobile.submitted && !mobile.value) {
      return { error: 'A mobile number is required. It can be changed but not removed.' }
    }

    const rawData = {
      first_name: firstName.value || undefined,
      last_name: lastName.value || undefined,
      mobile_number: mobile.value || undefined,
      default_country_code: defaultCountryCode,
      email: email.value || undefined,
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
      // The schema turns an absent name into '', which would blank a name the request never
      // mentioned. Only a submitted key is written; a submitted blank clears it.
      first_name: firstName.submitted ? validationResult.data.first_name : undefined,
      last_name: lastName.submitted ? validationResult.data.last_name : undefined,
      // An empty string reaches sanitizeEmail and becomes NULL, which is how a
      // cleared address is actually removed.
      email: email.submitted ? email.value : undefined,
      sms_opt_in: undefined,
      mobile_number: validationResult.data.mobile_number || undefined,
      default_country_code: defaultCountryCode
    })

    // The details are saved by now, so a consent failure must not read as "nothing saved".
    let smsPreferenceError: string | null = null
    if (serviceSmsPreference === 'on' || serviceSmsPreference === 'off') {
      try {
        await ConsentService.toggleSmsServiceOptIn(id, serviceSmsPreference === 'on', user.id)
      } catch (consentError) {
        logger.error('Customer saved but the SMS preference update failed', {
          error: consentError instanceof Error ? consentError : new Error(String(consentError)),
          metadata: { customerId: id },
        })
        smsPreferenceError = 'Saved, but the SMS preference failed to update. Try changing it again.'
      }
    }

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'customer',
      resource_id: id,
      operation_status: 'success',
      new_values: customer,
      ...(smsPreferenceError && { additional_info: { sms_preference_update_failed: true } })
    })

    revalidatePath('/customers')
    revalidatePath(`/customers/${id}`)
    revalidateTag('dashboard', { expire: 0 })

    if (smsPreferenceError) {
      return { error: smsPreferenceError, saved: true, data: customer }
    }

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

/**
 * Anonymises a customer. Needs `customers:delete`, the same permission merging needs: both
 * strip a record of its personal data for good. customers:manage alone used to be enough.
 */
export async function deleteCustomer(id: string) {
  try {
    const context = await requireCustomerContext('delete')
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

const MAX_IMPORT_ROWS = 2000

const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value

/** One CSV row. A row that fails is counted as invalid, as the service counts its own refusals. */
const ImportCustomerRowSchema = z.object({
  first_name: z.preprocess(blankToUndefined, z.string().trim().max(100, 'First name is too long').optional()),
  last_name: z.preprocess(blankToUndefined, z.string().trim().max(100, 'Last name is too long').optional()),
  mobile_number: z.string().trim().min(1, 'Mobile number is required').max(32, 'Mobile number is too long'),
  email: z.preprocess(blankToUndefined, optionalEmailSchema),
})

const ImportCustomersSchema = z
  .array(z.unknown())
  .min(1, 'The file has no customers to import')
  .max(MAX_IMPORT_ROWS, `Import at most ${MAX_IMPORT_ROWS.toLocaleString('en-GB')} customers at a time. Split the file and import each part.`)

export async function importCustomers(entries: ImportCustomerInput[]) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { user } = context

    const parsedEntries = ImportCustomersSchema.safeParse(entries)
    if (!parsedEntries.success) {
      return { error: parsedEntries.error.issues[0]?.message || 'Invalid import file' }
    }

    let rejectedRows = 0
    const serviceInput: CreateCustomerInput[] = []
    for (const entry of parsedEntries.data) {
      const row = ImportCustomerRowSchema.safeParse(entry)
      if (!row.success) {
        rejectedRows++
        continue
      }
      serviceInput.push({
        first_name: row.data.first_name,
        last_name: row.data.last_name,
        mobile_number: row.data.mobile_number,
        email: row.data.email,
        sms_opt_in: true
      })
    }

    const serviceResult = serviceInput.length > 0
      ? await CustomerService.importCustomers(serviceInput)
      : { created: [], skippedInvalid: 0, skippedDuplicates: 0, skippedExisting: 0 }
    const result = { ...serviceResult, skippedInvalid: serviceResult.skippedInvalid + rejectedRows }

    if (result.created.length > 0) {
      await logAuditEvent({
        user_id: user.id,
        user_email: user.email,
        operation_type: 'bulk_create',
        resource_type: 'customer',
        operation_status: 'success',
        additional_info: {
          total_received: parsedEntries.data.length,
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

const MAX_CUSTOMER_NOTES_LENGTH = 5000

/**
 * Saves the staff-only notes on a customer. The audit row records whether notes were there
 * before and after, and their length, but not the text: notes can hold anything staff write
 * about a guest, and the audit log must not become a second copy of it.
 */
export async function updateCustomerNotes(id: string, notes: string) {
  try {
    const context = await requireCustomerManageContext()
    if ('error' in context) {
      return { error: context.error }
    }
    const { supabase, user } = context

    if (!z.string().uuid().safeParse(id).success) {
      return { error: 'Customer not found' }
    }
    if (typeof notes !== 'string') {
      return { error: 'Notes must be text' }
    }
    const trimmedNotes = notes.trim()
    if (trimmedNotes.length > MAX_CUSTOMER_NOTES_LENGTH) {
      return { error: `Notes must be ${MAX_CUSTOMER_NOTES_LENGTH.toLocaleString('en-GB')} characters or fewer` }
    }

    const { data: before, error: beforeError } = await supabase
      .from('customers')
      .select('internal_notes')
      .eq('id', id)
      .maybeSingle()

    if (beforeError) {
      console.error('Error loading customer notes before update:', beforeError)
      return { error: 'Failed to save notes' }
    }
    if (!before) {
      return { error: 'Customer not found' }
    }

    const { data: updated, error } = await supabase
      .from('customers')
      .update({ internal_notes: trimmedNotes || null })
      .eq('id', id)
      .select('id')
      .maybeSingle()

    if (error) {
      console.error('Error updating customer notes:', error)
      return { error: 'Failed to save notes' }
    }
    // RLS or a concurrent delete can leave nothing updated without an error.
    if (!updated) {
      return { error: 'Customer not found' }
    }

    const previousNotes = typeof before.internal_notes === 'string' ? before.internal_notes : ''

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'customer',
      resource_id: id,
      operation_status: 'success',
      old_values: { has_internal_notes: previousNotes.length > 0, internal_notes_length: previousNotes.length },
      new_values: { has_internal_notes: trimmedNotes.length > 0, internal_notes_length: trimmedNotes.length },
      additional_info: { action: 'internal_notes_updated' },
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
  /**
   * Live runs: the number of customers handed to the bulk SMS job queue. The texts go out in
   * the background, and each recipient is re-checked against the consent rules and the SMS
   * safety limits when their batch runs, so a few may still be skipped then.
   */
  queued?: number
  /**
   * Kept for callers written before the send moved onto the job queue. It now carries the same
   * number as `queued` (handed over for sending), not a count of delivered texts.
   */
  sent?: number
  /** Always 0 on a live run now: skips happen later, inside the queued jobs. */
  skipped?: number
  /** The job queue ids, one per batch. */
  jobIds?: string[]
}

/** Recipients per queued job; matches enqueueBulkSMSJob so one job stays well inside its time limit. */
const WIN_BACK_JOB_BATCH_SIZE = 50

/**
 * Manual bulk-SMS win-back campaign.
 * Finds customers whose most recent booking (per `customer_scores.last_booking_date`) is older
 * than `inactiveSinceMonths` months ago, or who have never booked, and who pass the shared
 * marketing SMS eligibility rule (`getMarketingSmsIneligibleReason` in `lib/sms/bulk.ts`, the
 * same rule `sendBulkSms` applies). A dry run returns the count. A live run queues the send on
 * the bulk SMS job queue in batches of 50, so an audience over the 500-recipient limit of a
 * single `sendBulkSms` call still goes out and the request does not time out. Every batch's job
 * key is derived from its recipients and the message, so a double-click or a retry does not
 * text anyone twice.
 *
 * Requires `messages:send_marketing`, the permission the list's bulk SMS needs.
 */
export async function sendWinBackCampaign(
  params: WinBackCampaignParams
): Promise<WinBackCampaignResult> {
  const refusal = readOnlyRefusal('customers')
  if (refusal) return { error: refusal }
  try {
    const { user, error: authError } = await getCurrentUser()

    if (authError || !user) {
      return { error: 'Unauthorized' }
    }

    const canSendMarketing = await checkUserPermission('messages', 'send_marketing', user.id)
    if (!canSendMarketing) {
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

    const trimmedMessage = typeof message === 'string' ? message.trim() : ''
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

    type CustomerRelation = MarketingSmsEligibilityFields & { id: string }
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
                `customer_id, last_booking_date, customer:customers!inner(id, ${MARKETING_SMS_ELIGIBILITY_COLUMNS})`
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

    // The same rule sendBulkSms applies, so the dry-run count staff see is the number of
    // people who will actually be messaged.
    const customerIds = Array.from(
      new Set(
        scoreRows
          .map((row) => (Array.isArray(row.customer) ? row.customer[0] : row.customer))
          .filter((customer): customer is CustomerRelation =>
            Boolean(customer) && isEligibleForMarketingSms(customer as CustomerRelation)
          )
          .map((customer) => customer.id)
      )
    ).sort()

    const eligibleCount = customerIds.length

    if (dryRun) {
      return { success: true, count: eligibleCount }
    }

    if (eligibleCount === 0) {
      return { success: true, count: 0, queued: 0, sent: 0, skipped: 0, jobIds: [] }
    }

    const jobIds: string[] = []
    for (let i = 0; i < customerIds.length; i += WIN_BACK_JOB_BATCH_SIZE) {
      const batch = customerIds.slice(i, i + WIN_BACK_JOB_BATCH_SIZE)
      const batchIndex = i / WIN_BACK_JOB_BATCH_SIZE
      // Derived from the recipients and the message, never the clock: the same campaign sent
      // twice (a double-click, a retry) resolves to the same job and the same per-recipient
      // idempotency keys, so nobody is texted twice.
      const uniqueKey = buildBulkSmsDispatchKey({ customerIds: batch, message: trimmedMessage, batchIndex })
      const enqueueResult = await jobQueue.enqueue(
        'send_bulk_sms',
        { customerIds: batch, message: trimmedMessage, jobId: uniqueKey },
        { unique: uniqueKey }
      )

      if (!enqueueResult.success || !enqueueResult.jobId) {
        logger.error('[WinBackCampaign] Failed to queue a bulk SMS batch', {
          metadata: { batchIndex, queuedBatches: jobIds.length, error: enqueueResult.error ?? null },
        })
        await logAuditEvent({
          user_id: user.id,
          user_email: user.email,
          operation_type: 'win_back_campaign_sent',
          resource_type: 'customers',
          operation_status: 'failure',
          error_message: enqueueResult.error || 'Failed to queue bulk SMS job',
          additional_info: {
            inactive_since_months: inactiveSinceMonths,
            cutoff_date: cutoffIso,
            eligible_count: eligibleCount,
            queued_recipients: Math.min(i, eligibleCount),
            job_ids: jobIds,
            message_preview: trimmedMessage.slice(0, 80),
          },
        })
        const queuedSoFar = Math.min(i, eligibleCount)
        return {
          error:
            queuedSoFar > 0
              ? `Queued ${queuedSoFar} of ${eligibleCount} texts, then the rest failed to queue. Send again to queue the rest: nobody already queued will be texted twice.`
              : 'Failed to queue the campaign. Nothing was sent.',
        }
      }

      jobIds.push(enqueueResult.jobId)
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
        queued_recipients: eligibleCount,
        job_ids: jobIds,
        message_preview: trimmedMessage.slice(0, 80),
      },
    })

    return {
      success: true,
      count: eligibleCount,
      queued: eligibleCount,
      sent: eligibleCount,
      skipped: 0,
      jobIds,
    }
  } catch (error) {
    console.error('[WinBackCampaign] Unexpected error:', error)
    return { error: 'An unexpected error occurred' }
  }
}
