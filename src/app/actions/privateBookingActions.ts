'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { createClient } from '@/lib/supabase/server'
import { getCurrentUser } from '@/lib/supabase/current-user'
import { getAppUrl } from '@/lib/env'
import { createAdminClient } from '@/lib/supabase/admin'
import { PAYPAL_DEFAULT_CURRENCY, createSimplePayPalOrder, capturePayPalPayment, getPayPalOrder } from '@/lib/paypal'
import { payPalCaptureOutcome } from '@/lib/paypal-capture-outcome'
import { logger } from '@/lib/logger'
import { checkUserPermission } from '@/app/actions/rbac'
import {
  applyReferencePriceVisibility,
  stripPrivateBookingMoney,
} from '@/lib/private-bookings/pricing-visibility'
import { recordStaffReadOutConsent } from '@/lib/consent/staff-capture'
import { generateBookingToken } from '@/lib/private-bookings/booking-token'
import { privateBookingPortalLink } from '@/lib/private-bookings/portal-link'
import { revalidatePath, revalidateTag } from 'next/cache'
import { z } from 'zod'
import { getErrorMessage } from '@/lib/errors'
import type {
  PrivateBookingWithDetails,
  BookingStatus,
} from '@/types/private-bookings'
import type { ActionType } from '@/types/rbac'
import type { User as SupabaseUser } from '@supabase/supabase-js'

// General Manager override permission (SOP pack §5) — seeded by migration
// 20260705100003_pb_workflow_model.sql. The ActionType union in
// src/types/rbac.ts has not been extended yet, so the action name is asserted
// here; remove the assertion once 'gm_override' joins the union.
const GM_OVERRIDE_ACTION = 'gm_override' as ActionType

import { formatDateInLondon, toLocalIsoDate } from '@/lib/dateUtils'
import { sanitizeMoneyString } from '@/lib/utils'
import { logAuditEvent } from './audit'
import {
  PrivateBookingService,
  reconcileWaiverForPackage,
  privateBookingSchema,
  bookingNoteSchema,
  formatTimeToHHMM,
  ALLOWED_VENDOR_TYPES,
  CreatePrivateBookingInput,
  UpdatePrivateBookingInput,
  updateBalancePayment,
  deleteBalancePayment,
  updateDeposit,
  updateDepositAmount,
  finalizeDepositPayment,
  deleteDeposit,
  describeBlockedDeposit,
} from '@/services/private-bookings'
import { SmsQueueService } from '@/services/sms-queue' // Still needed for SMS actions
import { sendStaffOneOffEmail } from '@/lib/email/staff-one-off-email'
import { isStaffEmailOptionOn } from '@/lib/messaging/staff-email-option'
import { resolvePrivateBookingEmailRecipient } from '@/lib/private-bookings/email-recipient'
import { sendBookingCalendarInvite, sendDepositPaymentLinkEmail } from '@/lib/email/private-booking-emails'
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection'
import { hireNightWarning } from '@/services/private-bookings/night-clashes'
import { recheckConfirmation } from '@/services/private-bookings/confirmation-trigger'
import { isDepositAwaitingConfirmation } from '@/lib/private-bookings/deposit-confirmation'
import {
  confirmDeposit,
  DepositConfirmationError,
  type ConfirmDepositOutcome,
} from '@/services/private-bookings/deposit-confirmation'
import { settleWrite } from '@/lib/supabase/settle-write'
import { contactPhoneDiffersNote } from '@/services/private-bookings/contact-sync'
import {
  resolvePrivateBookingCancellationReason,
  type PrivateBookingCancellationReasonInput,
} from '@/lib/private-bookings/cancellation-reasons'

// Helper function to extract string values from FormData
const getString = (formData: FormData, key: string): string | undefined => {
  const value = formData.get(key)
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim()
  }
  return undefined
}

function getPayPalOrderAmount(order: any): number | null {
  const raw = order?.purchase_units?.[0]?.amount?.value
  const amount = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN
  return Number.isFinite(amount) ? amount : null
}

function getPayPalOrderCurrency(order: any): string | null {
  const raw = order?.purchase_units?.[0]?.amount?.currency_code
  return typeof raw === 'string' && raw.trim() ? raw.trim().toUpperCase() : null
}

function amountsMatch(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= 0.01
}

function normalizeActionError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * The line that appears on the guest's PayPal receipt.
 *
 * "Deposit for Birthday Party on 2026-09-20" put a raw ISO date in front of a customer, and a
 * booking whose date is still to be confirmed showed the placeholder date it was created with.
 */
function paypalDepositDescription(booking: {
  event_type?: string | null
  event_date?: string | null
  date_tbd?: boolean | null
  internal_notes?: string | null
}): string {
  const label = booking.event_type || 'Private Booking'
  if (!booking.event_date || isBookingDateTbd(booking)) return `Deposit for ${label}`
  return `Deposit for ${label} on ${formatDateInLondon(booking.event_date, { day: 'numeric', month: 'long', year: 'numeric' })}`
}

function logPrivateBookingActionError(
  message: string,
  error: unknown,
  metadata?: Record<string, unknown>
): void {
  logger.error(message, {
    error: normalizeActionError(error),
    metadata
  })
}

// Helper function that preserves empty strings (used to allow clearing optional fields)
const getStringAllowEmpty = (formData: FormData, key: string): string | undefined => {
  const value = formData.get(key)
  if (typeof value !== 'string') {
    return undefined
  }
  return value.trim()
}

const editBalancePaymentSchema = z.object({
  paymentId: z.string().uuid(),
  bookingId: z.string().uuid(),
  type: z.literal('balance'),
  amount: z.string().refine(v => !isNaN(parseFloat(v)) && parseFloat(v) > 0, {
    message: 'Amount must be greater than £0',
  }),
  method: z.enum(['cash', 'card', 'invoice']),
  notes: z.string().max(500).optional(),
})

const editDepositSchema = z.object({
  bookingId: z.string().uuid(),
  type: z.literal('deposit'),
  amount: z.string().refine(v => !isNaN(parseFloat(v)) && parseFloat(v) >= 0, {
    message: 'Amount must be £0 or greater',
  }),
  method: z.enum(['cash', 'card', 'invoice']),
})

const deletePaymentSchema = z.object({
  // DELIBERATE: paymentId can be 'deposit' (not a UUID) so z.string() not z.string().uuid()
  paymentId: z.string(),
  type: z.enum(['deposit', 'balance']),
  bookingId: z.string().uuid(),
})

type PrivateBookingsManageAction =
  | 'manage_catering'
  | 'manage_spaces'
  | 'manage_vendors'

type PrivateBookingsPermissionResult =
  | { error: string }
  | { user: SupabaseUser; admin: ReturnType<typeof createAdminClient> }

// This helper remains in the action, managing permission checks and user context
async function requirePrivateBookingsPermission(
  action: PrivateBookingsManageAction
): Promise<PrivateBookingsPermissionResult> {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  // Use PermissionService here if it were available
  const canManage = await checkUserPermission('private_bookings', action); // Using existing checkUserPermission
  if (!canManage) {
    return { error: 'Insufficient permissions' };
  }
  const admin = createAdminClient();
  return { user, admin };
}


/** Two staff notes as one, either of which may be absent. */
function joinWarnings(first: string | null | undefined, second: string | null | undefined): string | null {
  return [first, second].filter((part): part is string => Boolean(part)).join(' ') || null
}

// Get single private booking by ID
export async function getPrivateBooking(
  id: string,
  variant: 'detail' | 'edit' | 'messages' = 'detail'
) {
  const [hasView, hasManage, hasViewPricing] = await Promise.all([
    checkUserPermission('private_bookings', 'view'),
    checkUserPermission('private_bookings', 'manage'),
    checkUserPermission('private_bookings', 'view_pricing'),
  ])
  if (!hasView && !hasManage) {
    return { error: 'You do not have permission to view private bookings' }
  }

  try {
    const loaded =
      variant === 'edit'
        ? await PrivateBookingService.getBookingByIdForEdit(id)
        : variant === 'messages'
          ? await PrivateBookingService.getBookingByIdForMessages(id)
          : await PrivateBookingService.getBookingById(id)
    // Staff without view_pricing never receive the money (owner decision, 19 December 2026).
    // The edit page reads the booking itself and strips it the same way; its form leaves the
    // money fields out, and updatePrivateBooking ignores them from such staff.
    const data = hasViewPricing || hasManage ? loaded : stripPrivateBookingMoney(loaded)
    return { data };
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching private booking:', error);
    return { error: getErrorMessage(error) };
  }
}

// Create a new private booking
export async function createPrivateBooking(formData: FormData) {
  try {
    const isDateTbd = formData.get('date_tbd') === 'true'

    const rawData = {
      customer_first_name: (getString(formData, 'customer_first_name') || '').trim(),
      customer_last_name: getString(formData, 'customer_last_name'),
      customer_id: getString(formData, 'customer_id'),
      default_country_code: getString(formData, 'default_country_code'),
      contact_phone: getString(formData, 'contact_phone'),
      contact_email: getString(formData, 'contact_email'),
      event_date: getString(formData, 'event_date'),
      start_time: getString(formData, 'start_time') ? formatTimeToHHMM(getString(formData, 'start_time')) : undefined,
      setup_date: getString(formData, 'setup_date'),
      setup_time: getString(formData, 'setup_time') ? formatTimeToHHMM(getString(formData, 'setup_time')) : undefined,
      end_time: getString(formData, 'end_time') ? formatTimeToHHMM(getString(formData, 'end_time')) : undefined,
      guest_count: (() => {
        const value = getString(formData, 'guest_count')
        return value ? parseInt(value, 10) : undefined
      })(),
      event_type: getString(formData, 'event_type'),
      internal_notes: getString(formData, 'internal_notes'),
      contract_note: getString(formData, 'contract_note'),
      customer_requests: getString(formData, 'customer_requests'),
      special_requirements: getString(formData, 'special_requirements'),
      accessibility_needs: getString(formData, 'accessibility_needs'),
      source: getString(formData, 'source'),
      deposit_amount: (() => {
        const value = getString(formData, 'deposit_amount')
        return value ? parseFloat(value) : undefined
      })(),
      deposit_reduction_reason: getString(formData, 'deposit_reduction_reason'),
      deposit_waived: getString(formData, 'deposit_waived') === 'true',
      deposit_waived_reason: getString(formData, 'deposit_waived_reason'),
      balance_due_date: getString(formData, 'balance_due_date'),
      hold_expiry: getString(formData, 'deposit_due_date'),
      // Enquiry intake fields (SOP pack §9)
      layout: getString(formData, 'layout') as 'seated' | 'standing' | 'mixed' | undefined,
      guest_count_adults: (() => {
        const value = getString(formData, 'guest_count_adults')
        return value ? parseInt(value, 10) : undefined
      })(),
      guest_count_under_18: (() => {
        const value = getString(formData, 'guest_count_under_18')
        return value ? parseInt(value, 10) : undefined
      })(),
      bar_tab_required: getString(formData, 'bar_tab_required') === 'true',
      bar_tab_limit: (() => {
        const value = getString(formData, 'bar_tab_limit')
        return value ? parseFloat(value) : undefined
      })(),
      bar_tab_prepaid_amount: (() => {
        const value = getString(formData, 'bar_tab_prepaid_amount')
        return value ? parseFloat(value) : undefined
      })(),
      bar_tab_preauth_reference: getString(formData, 'bar_tab_preauth_reference'),
      outside_food: getString(formData, 'outside_food') === 'true',
      high_power_equipment: getString(formData, 'high_power_equipment') === 'true',
      decorations_plan: getString(formData, 'decorations_plan'),
      dogs_expected: getString(formData, 'dogs_expected') === 'true',
      special_risk_notes: getString(formData, 'special_risk_notes'),
      communication_preference: getString(formData, 'communication_preference'),
      cleardown_time: getString(formData, 'cleardown_time') ? formatTimeToHHMM(getString(formData, 'cleardown_time')) : undefined,
    }

    // Validate data and fetch auth/permission in parallel
    const validationResult = privateBookingSchema.safeParse(rawData)
    if (!validationResult.success) {
      return { error: validationResult.error.errors[0].message }
    }

    const bookingData = validationResult.data

    if (!bookingData.customer_id && !bookingData.contact_phone) {
      return { error: 'Select an existing customer or enter a phone number' }
    }

    const [{ user }, canCreate, canManage] = await Promise.all([
      getCurrentUser(),
      checkUserPermission('private_bookings', 'create'),
      checkUserPermission('private_bookings', 'manage'),
    ])

    if (!canCreate && !canManage) {
      return { error: 'You do not have permission to create private bookings' }
    }

    // SOP §12: reducing the deposit below the £250 default needs the General
    // Manager override permission, not just a recorded reason.
    if (bookingData.deposit_amount !== undefined && bookingData.deposit_amount < 250) {
      const canOverride = await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION)
      if (!canOverride) {
        return { error: 'Deposit reductions need General Manager override permission' }
      }
    }

    // Call Service
    const booking = await PrivateBookingService.createBooking({
      ...bookingData,
      customer_last_name: bookingData.customer_last_name || undefined,
      customer_id: bookingData.customer_id || undefined,
      default_country_code: bookingData.default_country_code || undefined,
      contact_phone: bookingData.contact_phone || undefined,
      contact_email: bookingData.contact_email || undefined,
      event_date: bookingData.event_date || undefined,
      start_time: bookingData.start_time || undefined,
      end_time: bookingData.end_time || undefined,
      setup_date: bookingData.setup_date || undefined,
      setup_time: bookingData.setup_time || undefined,
      guest_count: bookingData.guest_count,
      event_type: bookingData.event_type || undefined,
      internal_notes: bookingData.internal_notes || undefined,
      contract_note: bookingData.contract_note || undefined,
      customer_requests: bookingData.customer_requests || undefined,
      special_requirements: bookingData.special_requirements || undefined,
      accessibility_needs: bookingData.accessibility_needs || undefined,
      source: bookingData.source || undefined,
      deposit_amount: bookingData.deposit_amount,
      deposit_reduction_reason: bookingData.deposit_reduction_reason || undefined,
      deposit_waived: bookingData.deposit_waived,
      deposit_waived_reason: bookingData.deposit_waived_reason || undefined,
      balance_due_date: bookingData.balance_due_date || undefined,
      hold_expiry: bookingData.hold_expiry || undefined,
      layout: bookingData.layout,
      guest_count_adults: bookingData.guest_count_adults,
      guest_count_under_18: bookingData.guest_count_under_18,
      bar_tab_required: bookingData.bar_tab_required,
      bar_tab_limit: bookingData.bar_tab_limit,
      bar_tab_prepaid_amount: bookingData.bar_tab_prepaid_amount,
      bar_tab_preauth_reference: bookingData.bar_tab_preauth_reference || undefined,
      outside_food: bookingData.outside_food,
      high_power_equipment: bookingData.high_power_equipment,
      decorations_plan: bookingData.decorations_plan || undefined,
      dogs_expected: bookingData.dogs_expected,
      special_risk_notes: bookingData.special_risk_notes || undefined,
      communication_preference: bookingData.communication_preference || undefined,
      cleardown_time: bookingData.cleardown_time || undefined,
      created_by: user?.id,
      date_tbd: isDateTbd
    } as CreatePrivateBookingInput);

    // Staff read the guest the marketing notice and they said yes (owner decision D32).
    if (user?.id) {
      await recordStaffReadOutConsent({
        saidYes: formData.get('marketing_texts_yes') === 'true',
        customerId: booking.customer_id,
        actorUserId: user.id,
        source: 'staff_private_booking',
        relatedEntityType: 'private_booking',
        relatedEntityId: booking.id,
      })
    }

    await logAuditEvent({
      user_id: user?.id,
      operation_type: 'create',
      resource_type: 'private_booking',
      resource_id: booking.id,
      operation_status: 'success',
      additional_info: {
        ...(bookingData.deposit_amount !== undefined && bookingData.deposit_amount > 0 && bookingData.deposit_amount < 250
          ? { deposit_reduced_to: bookingData.deposit_amount, deposit_reduction_reason: bookingData.deposit_reduction_reason }
          : {}),
        ...(bookingData.deposit_waived
          ? { deposit_waived: true, deposit_waived_reason: bookingData.deposit_waived_reason }
          : {}),
      },
    })

    revalidatePath('/private-bookings')
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    // D24: diners, event seats or events already in the rooms that night are warned about, not refused.
    // BK-163: a contact phone that is not the customer's mobile is noted, so a typo is caught.
    const warning = joinWarnings(await hireNightWarning(booking.id), await contactPhoneDiffersNote(booking.id).catch(() => null))
    return warning ? { success: true, data: booking, warning } : { success: true, data: booking }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error creating private booking:', error)
    return { error: getErrorMessage(error) }
  }
}

/** Edit form fields that set money; ignored on save for staff without view_pricing. */
const PRIVATE_BOOKING_EDIT_MONEY_FIELDS = [
  'deposit_amount',
  'deposit_reduction_reason',
  'deposit_waived',
  'deposit_waived_reason',
  'bar_tab_limit',
  'bar_tab_prepaid_amount',
] as const

// Update private booking
export async function updatePrivateBooking(id: string, formData: FormData) {
  const [hasEdit, hasManage, hasViewPricing] = await Promise.all([
    checkUserPermission('private_bookings', 'edit'),
    checkUserPermission('private_bookings', 'manage'),
    checkUserPermission('private_bookings', 'view_pricing'),
  ])
  if (!hasEdit && !hasManage) {
    return { error: 'You do not have permission to update private bookings' }
  }
  // Staff without view_pricing get the edit form without the money fields. Anything money they
  // post anyway is ignored, so the stored deposit and bar tab amounts stay as they are.
  const canChangeMoney = hasViewPricing || hasManage

  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  const isDateTbd = formData.get('date_tbd') === 'true'

  const setupTimeRaw = getStringAllowEmpty(formData, 'setup_time')
  const endTimeRaw = getStringAllowEmpty(formData, 'end_time')

  const rawData = {
    customer_first_name: (getString(formData, 'customer_first_name') || '').trim(),
    customer_last_name: getStringAllowEmpty(formData, 'customer_last_name'),
    customer_id: getString(formData, 'customer_id'),
    default_country_code: getString(formData, 'default_country_code'),
    contact_phone: getStringAllowEmpty(formData, 'contact_phone'),
    contact_email: getStringAllowEmpty(formData, 'contact_email'),
    event_date: getString(formData, 'event_date'),
    start_time: getString(formData, 'start_time') ? formatTimeToHHMM(getString(formData, 'start_time')) : undefined,
    setup_date: getStringAllowEmpty(formData, 'setup_date'),
    setup_time:
      setupTimeRaw === undefined
        ? undefined
        : setupTimeRaw === ''
          ? ''
          : formatTimeToHHMM(setupTimeRaw),
    end_time:
      endTimeRaw === undefined
        ? undefined
        : endTimeRaw === ''
          ? ''
          : formatTimeToHHMM(endTimeRaw),
    guest_count: (() => {
      const value = getString(formData, 'guest_count')
      return value ? parseInt(value, 10) : undefined
    })(),
    event_type: getStringAllowEmpty(formData, 'event_type'),
    internal_notes: getStringAllowEmpty(formData, 'internal_notes'),
    contract_note: getStringAllowEmpty(formData, 'contract_note'),
    customer_requests: getStringAllowEmpty(formData, 'customer_requests'),
    special_requirements: getStringAllowEmpty(formData, 'special_requirements'),
    accessibility_needs: getStringAllowEmpty(formData, 'accessibility_needs'),
    source: getStringAllowEmpty(formData, 'source'),
    deposit_amount: (() => {
      const value = getStringAllowEmpty(formData, 'deposit_amount')
      return value ? parseFloat(value) : undefined
    })(),
    deposit_reduction_reason: getString(formData, 'deposit_reduction_reason'),
    deposit_waived: formData.has('deposit_waived')
      ? formData.getAll('deposit_waived').includes('true')
      : undefined,
    deposit_waived_reason: getString(formData, 'deposit_waived_reason'),
    balance_due_date: getStringAllowEmpty(formData, 'balance_due_date'),
    has_open_dispute: formData.has('has_open_dispute')
      ? formData.getAll('has_open_dispute').includes('true')
      : undefined,
    status: getString(formData, 'status') as BookingStatus | undefined,
    // Enquiry intake fields (SOP pack §9) — undefined when absent so partial
    // edits leave the stored values untouched.
    layout: getString(formData, 'layout') as 'seated' | 'standing' | 'mixed' | undefined,
    guest_count_adults: (() => {
      const value = getStringAllowEmpty(formData, 'guest_count_adults')
      return value ? parseInt(value, 10) : undefined
    })(),
    guest_count_under_18: (() => {
      const value = getStringAllowEmpty(formData, 'guest_count_under_18')
      return value ? parseInt(value, 10) : undefined
    })(),
    bar_tab_required: formData.has('bar_tab_required')
      ? formData.getAll('bar_tab_required').includes('true')
      : undefined,
    bar_tab_limit: (() => {
      const value = getStringAllowEmpty(formData, 'bar_tab_limit')
      return value ? parseFloat(value) : undefined
    })(),
    bar_tab_prepaid_amount: (() => {
      const value = getStringAllowEmpty(formData, 'bar_tab_prepaid_amount')
      return value ? parseFloat(value) : undefined
    })(),
    bar_tab_preauth_reference: getStringAllowEmpty(formData, 'bar_tab_preauth_reference'),
    outside_food: formData.has('outside_food')
      ? formData.getAll('outside_food').includes('true')
      : undefined,
    high_power_equipment: formData.has('high_power_equipment')
      ? formData.getAll('high_power_equipment').includes('true')
      : undefined,
    decorations_plan: getStringAllowEmpty(formData, 'decorations_plan'),
    dogs_expected: formData.has('dogs_expected')
      ? formData.getAll('dogs_expected').includes('true')
      : undefined,
    special_risk_notes: getStringAllowEmpty(formData, 'special_risk_notes'),
    communication_preference: getStringAllowEmpty(formData, 'communication_preference'),
    cleardown_time: (() => {
      const raw = getStringAllowEmpty(formData, 'cleardown_time')
      if (raw === undefined) return undefined
      return raw === '' ? '' : formatTimeToHHMM(raw)
    })(),
  }

  if (!canChangeMoney) {
    for (const field of PRIVATE_BOOKING_EDIT_MONEY_FIELDS) {
      delete (rawData as Record<string, unknown>)[field]
    }
  }

  // Validate data
  const validationResult = privateBookingSchema.safeParse(rawData)
  if (!validationResult.success) {
    return { error: validationResult.error.errors[0].message }
  }

  const bookingData = validationResult.data

  // SOP §12: reducing the deposit below the £250 default needs the General
  // Manager override permission, not just a recorded reason.
  if (bookingData.deposit_amount !== undefined && bookingData.deposit_amount < 250) {
    const canOverride = await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION)
    if (!canOverride) {
      return { error: 'Deposit reductions need General Manager override permission' }
    }
  }

  try {
    // Call Service
    const booking = await PrivateBookingService.updateBooking(id, {
      ...bookingData,
      // SOP §15: why the date moved — audited by the service, never stored as a column.
      date_change_reason: getString(formData, 'date_change_reason'),
      date_tbd: isDateTbd
    } as UpdatePrivateBookingInput, user.id);

    try {
      await logAuditEvent({
        user_id: user.id,
        operation_type: 'update',
        resource_type: 'private_booking',
        resource_id: id,
        operation_status: 'success',
        additional_info: {
          action: 'update_private_booking',
          status: bookingData.status ?? null,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for updatePrivateBooking', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId: id },
      })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${id}`)
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    // D24: diners, event seats or events already in the rooms that night are warned about, not refused.
    // BK-163: a contact phone that is not the customer's mobile is noted, so a typo is caught.
    const warning = joinWarnings(await hireNightWarning(id), await contactPhoneDiffersNote(id).catch(() => null))
    return warning ? { success: true, data: booking, warning } : { success: true, data: booking }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating private booking:', error)
    return { error: getErrorMessage(error) }
  }
}

// Update booking status
export async function updateBookingStatus(id: string, status: BookingStatus) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to update private bookings' }
  }

  try {
    const { user } = await getCurrentUser()

    if (!user) {
      return { error: 'Not authenticated' }
    }

    await PrivateBookingService.updateBookingStatus(id, status, user.id);

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${id}`)
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    // Confirming or reinstating a hire (BK-070, D24): warn about diners, event seats or events
    // already in its rooms that night.
    const warning = status === 'confirmed' || status === 'draft' ? await hireNightWarning(id) : null
    return warning ? { success: true, warning } : { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating booking status:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function addPrivateBookingNote(bookingId: string, note: string) {
  const validation = bookingNoteSchema.safeParse({ note })
  if (!validation.success) {
    return { error: validation.error.errors[0]?.message ?? 'Note validation failed.' }
  }

  const [{ user }, canEdit, canManageNotes] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'edit'),
    checkUserPermission('private_bookings', 'manage'),
  ])

  if (!user) {
    return { error: 'You must be signed in to add a note' }
  }

  if (!canEdit && !canManageNotes) {
    return { error: 'You do not have permission to add notes to private bookings' }
  }

  const trimmedNote = validation.data.note

  try {
    await PrivateBookingService.addNote(bookingId, trimmedNote, user.id, user.email || undefined)
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error recording booking note:', error)
    return { error: getErrorMessage(error) }
  }
}

/**
 * Return whether a private booking can still be hard-deleted.
 *
 * SOP §8: a booking is delete-eligible only when no payment has been made,
 * no contract or document has been generated, and no customer SMS or email
 * has been sent or scheduled. Cancelled bookings are NOT exempt —
 * cancellation records must be retained. This mirrors the DB trigger
 * `private_bookings_delete_gate` so the UI can disable the delete button
 * before the user commits, avoiding a dead-end database error.
 *
 * @param bookingId — the UUID of the booking to check
 */
export async function getBookingDeleteEligibility(bookingId: string): Promise<{
  canDelete: boolean
  sentCount: number
  scheduledCount: number
  reason?: string
}> {
  const { user } = await getCurrentUser()

  if (!user) {
    return {
      canDelete: false,
      sentCount: 0,
      scheduledCount: 0,
      reason: 'Unauthorized'
    }
  }

  const canDelete = await checkUserPermission('private_bookings', 'delete')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canDelete) {
    return {
      canDelete: false,
      sentCount: 0,
      scheduledCount: 0,
      reason: 'You do not have permission to delete private bookings'
    }
  }

  const admin = createAdminClient()

  const { data: booking, error: bookingError } = await admin
    .from('private_bookings')
    .select('status, deposit_paid_date, contract_version')
    .eq('id', bookingId)
    .single()

  if (bookingError || !booking) {
    return {
      canDelete: false,
      sentCount: 0,
      scheduledCount: 0,
      reason: 'Booking not found'
    }
  }

  if (booking.deposit_paid_date) {
    return {
      canDelete: false,
      sentCount: 0,
      scheduledCount: 0,
      reason: 'A deposit has been paid — cancel instead of delete'
    }
  }

  if ((booking.contract_version ?? 0) > 0) {
    return {
      canDelete: false,
      sentCount: 0,
      scheduledCount: 0,
      reason: 'A contract has been generated — cancel instead of delete'
    }
  }

  const [smsResult, paymentsResult, documentsResult, emailsResult] = await Promise.all([
    admin.from('private_booking_sms_queue').select('status, scheduled_for').eq('booking_id', bookingId),
    admin.from('private_booking_payments').select('id', { count: 'exact', head: true }).eq('booking_id', bookingId),
    admin.from('private_booking_documents').select('id', { count: 'exact', head: true }).eq('booking_id', bookingId),
    admin.from('email_messages').select('id', { count: 'exact', head: true }).eq('private_booking_id', bookingId).neq('direction', 'inbound'),
  ])

  const gateError = smsResult.error || paymentsResult.error || documentsResult.error || emailsResult.error
  if (gateError) {
    logPrivateBookingActionError('Error checking delete eligibility:', gateError, {
      bookingId
    })
    return {
      canDelete: false,
      sentCount: 0,
      scheduledCount: 0,
      reason: 'Unable to verify delete eligibility — please try again'
    }
  }

  const rows = smsResult.data ?? []
  const now = Date.now()

  const sentCount = rows.filter((row) => row.status === 'sent').length
  const scheduledCount = rows.filter((row) => {
    if (row.status !== 'approved') return false
    if (!row.scheduled_for) return false
    const scheduledAt = Date.parse(row.scheduled_for)
    return Number.isFinite(scheduledAt) && scheduledAt > now
  }).length

  if ((paymentsResult.count ?? 0) > 0) {
    return {
      canDelete: false,
      sentCount,
      scheduledCount,
      reason: 'Payments have been recorded — cancel instead of delete'
    }
  }

  if ((documentsResult.count ?? 0) > 0) {
    return {
      canDelete: false,
      sentCount,
      scheduledCount,
      reason: 'A contract or document has been generated — cancel instead of delete'
    }
  }

  if ((emailsResult.count ?? 0) > 0) {
    return {
      canDelete: false,
      sentCount,
      scheduledCount,
      reason: 'The customer has been emailed — cancel instead of delete'
    }
  }

  if (sentCount > 0) {
    return {
      canDelete: false,
      sentCount,
      scheduledCount,
      reason: `${sentCount} SMS already sent to the customer — cancel instead of delete`
    }
  }

  if (scheduledCount > 0) {
    return {
      canDelete: false,
      sentCount,
      scheduledCount,
      reason: `${scheduledCount} SMS scheduled to send — cancel instead of delete`
    }
  }

  return {
    canDelete: true,
    sentCount,
    scheduledCount
  }
}

/** Cancellation messages that name no amount, so staff without view_pricing may preview them. */
const CANCELLATION_TEMPLATES_WITHOUT_AMOUNTS = new Set<string>([
  'booking_cancelled_hold',
  'booking_cancelled_review_pending',
  'booking_cancelled_manual_review',
])

/**
 * Resolve the financial outcome and the exact SMS body that will be sent
 * when this booking is cancelled now. Used by the Cancel confirmation
 * modal to show the admin what the customer will receive.
 *
 * Returns `null` preview_body on error so callers can still show a
 * confirmation dialog; they just won't be able to preview the SMS.
 */
export async function getCancellationPreview(
  bookingId: string,
  retention?: { retainedAmount: number } | null,
  costs?: { amount: number } | null
): Promise<{
  outcome: import('@/services/private-bookings/financial').CancellationFinancialOutcome | null
  refund_amount: number
  retained_amount: number
  deposit_deduction: number
  max_retainable: number
  /** The refund before any costs are kept: the most that may be kept for costs. */
  refund_before_costs?: number
  preview_body: string | null
  /**
   * True for staff without view_pricing: every amount is 0, and the guest's message is left out
   * when it names an amount. The dialog then shows neither.
   */
  pricing_hidden?: boolean
  error?: string
}> {
  const { user } = await getCurrentUser()

  if (!user) {
    return {
      outcome: null,
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
      preview_body: null,
      error: 'Unauthorized',
    }
  }

  const [hasEdit, hasManage, hasViewPricing] = await Promise.all([
    checkUserPermission('private_bookings', 'edit'),
    checkUserPermission('private_bookings', 'manage'),
    checkUserPermission('private_bookings', 'view_pricing'),
  ])
  if (!hasEdit && !hasManage) {
    return {
      outcome: null,
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
      preview_body: null,
      error: 'You do not have permission to cancel private bookings',
    }
  }
  const canViewPricing = hasViewPricing || hasManage

  try {
    const { getPrivateBookingCancellationOutcome } = await import(
      '@/services/private-bookings/financial'
    )
    const [{ chooseCancellationVariant, refundBeforeCosts }, outcome, bookingResult] = await Promise.all([
      import('@/lib/private-bookings/cancellation-variant'),
      getPrivateBookingCancellationOutcome(bookingId),
      getPrivateBooking(bookingId),
    ])

    const booking = bookingResult?.data ?? null
    const customerFirstName =
      booking?.customer_first_name ?? booking?.customer_name ?? null
    const eventDateReadable = booking?.event_date
      ? formatDateInLondon(booking.event_date, {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : 'your event date'

    // The same rule cancelBooking sends by (BK-065), so the preview is the message.
    const decisions = { retainedAmount: retention?.retainedAmount ?? null, costsKept: costs?.amount ?? null }
    const variant = chooseCancellationVariant(
      outcome,
      { customerFirstName, eventDate: eventDateReadable, wasConfirmed: booking?.status === 'confirmed' },
      decisions,
    )
    const base = refundBeforeCosts(outcome, decisions)
    const previewBody = variant.messageBody
    const previewRefund = variant.refundAmount
    const previewRetained = variant.retainedAmount

    // Staff without view_pricing see the outcome, not the money (owner decision, 19 December
    // 2026): no amounts, and the guest's message only when it names none.
    if (!canViewPricing) {
      return {
        outcome: outcome.outcome,
        refund_amount: 0,
        retained_amount: 0,
        deposit_deduction: 0,
        max_retainable: 0,
        preview_body: CANCELLATION_TEMPLATES_WITHOUT_AMOUNTS.has(variant.triggerType) ? previewBody : null,
        pricing_hidden: true,
      }
    }

    return {
      outcome: outcome.outcome,
      refund_amount: previewRefund,
      retained_amount: previewRetained,
      deposit_deduction: outcome.deposit_deduction,
      max_retainable: outcome.max_retainable,
      ...(base ? { refund_before_costs: base.refund } : {}),
      preview_body: previewBody,
    }
  } catch (error) {
    logPrivateBookingActionError('Error computing cancellation preview:', error, {
      bookingId,
    })
    return {
      outcome: null,
      refund_amount: 0,
      retained_amount: 0,
      deposit_deduction: 0,
      max_retainable: 0,
      preview_body: null,
      error: 'Failed to compute cancellation preview',
    }
  }
}

/**
 * Resolve the exact SMS body that will be sent when a booking is marked
 * complete. Used by the Mark-as-Complete confirmation modal.
 */
export async function getCompletionPreview(bookingId: string): Promise<{
  preview_body: string | null
  error?: string
}> {
  const { user } = await getCurrentUser()

  if (!user) return { preview_body: null, error: 'Unauthorized' }

  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return {
      preview_body: null,
      error: 'You do not have permission to update private bookings',
    }
  }

  try {
    const [{ bookingCompletedThanksMessage }, bookingResult] = await Promise.all([
      import('@/lib/private-bookings/messages'),
      getPrivateBooking(bookingId),
    ])

    const booking = bookingResult?.data ?? null
    const customerFirstName =
      booking?.customer_first_name ?? booking?.customer_name ?? null

    const previewBody = bookingCompletedThanksMessage({ customerFirstName })
    return { preview_body: previewBody }
  } catch (error) {
    logPrivateBookingActionError('Error computing completion preview:', error, {
      bookingId,
    })
    return { preview_body: null, error: 'Failed to compute completion preview' }
  }
}

// Delete private booking
export async function deletePrivateBooking(id: string) {
  const [{ user }, canDelete, canManageDelete] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'delete'),
    checkUserPermission('private_bookings', 'manage'),
  ])

  if (!canDelete && !canManageDelete) {
    return { error: 'You do not have permission to delete private bookings' }
  }

  try {
    await PrivateBookingService.deletePrivateBooking(id);

    await logAuditEvent({
      user_id: user?.id,
      operation_type: 'delete',
      resource_type: 'private_booking',
      resource_id: id,
      operation_status: 'success',
    })

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${id}`)
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error deleting private booking:', error)
    return { error: getErrorMessage(error) }
  }
}

/**
 * View access, and whether the prices may be seen too, for the reference lists (rooms, catering,
 * suppliers). Staff without view_pricing get the lists with the prices taken out (owner decision,
 * 19 December 2026).
 */
async function referenceListAccess(): Promise<{ canView: boolean; canViewPricing: boolean }> {
  const [hasView, hasManage, hasViewPricing] = await Promise.all([
    checkUserPermission('private_bookings', 'view'),
    checkUserPermission('private_bookings', 'manage'),
    checkUserPermission('private_bookings', 'view_pricing'),
  ])
  return { canView: hasView || hasManage, canViewPricing: hasViewPricing || hasManage }
}

// Get venue spaces
export async function getVenueSpaces(activeOnly = true) {
  const { canView, canViewPricing } = await referenceListAccess()
  if (!canView) {
    return { error: 'You do not have permission to view private bookings' }
  }

  try {
    const spaces = await PrivateBookingService.getVenueSpaces(activeOnly);
    const data = applyReferencePriceVisibility(spaces ?? [], canViewPricing);
    return { data };
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching venue spaces:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getVenueSpacesForManagement() {
  const permission = await requirePrivateBookingsPermission('manage_spaces')
  if ('error' in permission) {
    return { error: permission.error }
  }

  try {
    const data = await PrivateBookingService.getVenueSpacesForManagement();
    return { data };
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching venue spaces for management:', error)
    return { error: getErrorMessage(error) }
  }
}

// Get catering packages
export async function getCateringPackages(activeOnly = true) {
  const { canView, canViewPricing } = await referenceListAccess()
  if (!canView) {
    return { error: 'You do not have permission to view private bookings' }
  }

  try {
    const packages = await PrivateBookingService.getCateringPackages(activeOnly);
    const data = applyReferencePriceVisibility(packages ?? [], canViewPricing);
    return { data };
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching catering packages:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getCateringPackagesForManagement() {
  const permission = await requirePrivateBookingsPermission('manage_catering')
  if ('error' in permission) {
    return { error: permission.error }
  }

  try {
    const data = await PrivateBookingService.getCateringPackagesForManagement();
    return { data };
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching catering packages for management:', error)
    return { error: getErrorMessage(error) }
  }
}

// Get vendors
export async function getVendors(serviceType?: string, activeOnly = true) {
  const { canView, canViewPricing } = await referenceListAccess()
  if (!canView) {
    return { error: 'You do not have permission to view private bookings' }
  }

  try {
    const rawData = await PrivateBookingService.getVendors(serviceType, activeOnly);
    // sanitizeMoneyString applied here
    const normalizedData = (rawData || []).map(vendor => {
      const normalizedRate = sanitizeMoneyString(vendor.typical_rate)
      return {
        ...vendor,
        typical_rate_normalized: normalizedRate,
      }
    })

    return { data: applyReferencePriceVisibility(normalizedData, canViewPricing) };
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching vendors:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getVendorsForManagement() {
  const permission = await requirePrivateBookingsPermission('manage_vendors')
  if ('error' in permission) {
    return { error: permission.error }
  }

  try {
    const data = await PrivateBookingService.getVendorsForManagement();
    const normalizedData = (data || []).map(vendor => ({
      ...vendor,
      typical_rate_normalized: sanitizeMoneyString(vendor.typical_rate)
    }))
    return { data: normalizedData }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching vendors for management:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function getVendorRate(vendorId: string) {
  const { canView, canViewPricing } = await referenceListAccess()
  if (!canView) {
    return { error: 'You do not have permission to view private bookings' }
  }
  if (!canViewPricing) {
    return { error: 'You do not have permission to view private hire prices' }
  }

  try {
    const data = await PrivateBookingService.getVendorRate(vendorId);
    if (!data) {
      return { error: 'Vendor not found' }
    }
    const normalizedRate = sanitizeMoneyString(data.typical_rate)

    return {
      data: {
        vendor_id: data.id,
        typical_rate: data.typical_rate ?? null,
        typical_rate_normalized: normalizedRate
      }
    }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error fetching vendor rate:', error)
    return { error: getErrorMessage(error) }
  }
}

// Record deposit payment
export async function recordDepositPayment(bookingId: string, formData: FormData) {
  const [{ user }, canManageDeposits] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'manage_deposits'),
  ])

  if (!canManageDeposits) {
    return { error: 'You do not have permission to record deposits' }
  }

  const paymentMethod = getString(formData, 'payment_method')
  const amountRaw = getString(formData, 'amount')
  const amount = amountRaw ? parseFloat(amountRaw) : NaN
  if (!Number.isFinite(amount) || amount <= 0) {
    return { success: false, error: 'Invalid deposit amount' }
  }

  const VALID_PAYMENT_METHODS = ['cash', 'card', 'invoice'] as const
  type ValidPaymentMethod = typeof VALID_PAYMENT_METHODS[number]
  if (!paymentMethod || !(VALID_PAYMENT_METHODS as readonly string[]).includes(paymentMethod)) {
    return { success: false, error: 'Invalid payment method' }
  }

  try {
    const result = await PrivateBookingService.recordDeposit(
      bookingId,
      amount,
      paymentMethod,
      user?.id || undefined
    )

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'private_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'record_deposit_payment',
          amount,
          payment_method: paymentMethod,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for recordDepositPayment', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId },
      })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    // Review BK-005: the person recording the money is told when it did not confirm the booking,
    // and why, rather than the modal simply closing.
    return result.confirmationBlocked
      ? { ...result, warning: describeBlockedDeposit(result.confirmationBlockedReasons ?? []) }
      : result
  } catch (error: unknown) {
    logger.error('Error recording deposit payment', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId }
    })
    return { success: false, error: getErrorMessage(error) }
  }
}

// Record a balance payment (partial or full)
export async function recordFinalPayment(bookingId: string, formData: FormData) {
  const [{ user }, canManageDeposits] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'manage_deposits'),
  ])

  if (!canManageDeposits) {
    return { error: 'You do not have permission to record payments' }
  }

  const paymentMethod = getString(formData, 'payment_method')
  if (!paymentMethod || !(['cash', 'card', 'invoice'] as const).includes(paymentMethod as 'cash' | 'card' | 'invoice')) {
    return { success: false, error: 'Invalid payment method' }
  }

  const amountRaw = getString(formData, 'amount')
  const amount = amountRaw ? parseFloat(amountRaw) : NaN

  if (!Number.isFinite(amount) || amount <= 0) {
    return { success: false, error: 'Invalid payment amount' }
  }

  try {
    const result = await PrivateBookingService.recordBalancePayment(
      bookingId,
      amount,
      paymentMethod,
      user?.id || undefined
    )

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'private_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'record_final_payment',
          amount,
          payment_method: paymentMethod,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for recordFinalPayment', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId },
      })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    return result
  } catch (error: unknown) {
    logger.error('Error recording balance payment', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId }
    })
    return { success: false, error: getErrorMessage(error) }
  }
}

// Cancel a private booking and notify customer by SMS.
// For sub-30-day cancellations with a paid deposit, SOP §14 requires a
// manager retention decision (0..deposit + reason) — pass it via `retention`.
// `reason` is required: one of the fixed codes in
// src/lib/private-bookings/cancellation-reasons.ts (date_unavailable, price, group_too_big,
// no_reply, chose_elsewhere, duplicate_or_test, other), with an optional note that "other" must
// carry. Checked here, not only in the dialogs, so no caller can cancel without saying why.
export async function cancelPrivateBooking(
  bookingId: string,
  reason: PrivateBookingCancellationReasonInput,
  retention?: { retainedAmount: number; reason: string } | null,
  capture?: {
    channel?: 'email' | 'whatsapp' | 'text' | 'phone' | 'in_person' | 'other'
    receivedAt?: string
  } | null,
  costsKept?: { amount: number; reason: string } | null
) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to cancel private bookings' }
  }

  // How much of the deposit to keep, and any costs kept, are money decisions: staff without
  // view_pricing do not see the amounts, so they cannot make them (owner decision, 19 December 2026).
  if (retention || costsKept) {
    const [hasViewPricing, hasManage] = await Promise.all([
      checkUserPermission('private_bookings', 'view_pricing'),
      checkUserPermission('private_bookings', 'manage'),
    ])
    if (!hasViewPricing && !hasManage) {
      return { error: 'Deciding how much of the deposit to keep needs pricing access. Ask a manager to cancel this booking.' }
    }
  }

  // Owner decision D26: keeping costs back from a refund is a manager's call, as retention is.
  if (costsKept && costsKept.amount > 0) {
    const canOverride = await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION)
    if (!canOverride) {
      return { error: 'Keeping costs back from a refund requires General Manager override permission' }
    }
  }

  // SOP §14/§25: retaining any part of the deposit is a General Manager
  // decision — require the gm_override permission.
  if (retention && retention.retainedAmount > 0) {
    const canOverride = await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION)
    if (!canOverride) {
      return { error: 'Retaining a deposit requires General Manager override permission' }
    }
  }

  const resolvedReason = resolvePrivateBookingCancellationReason(reason)
  if (!resolvedReason.ok) {
    return { error: resolvedReason.error }
  }

  // Get current user
  const { user } = await getCurrentUser()

  try {
    const result = await PrivateBookingService.cancelBooking(
      bookingId,
      resolvedReason.stored,
      user?.id || undefined,
      (retention || capture || costsKept)
        ? { retentionDecision: retention ?? null, capture: capture ?? null, costsKept: costsKept ?? null }
        : undefined
    )

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    return result
  } catch (error: unknown) {
    logger.error('Error cancelling private booking', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId }
    })
    return { success: false, error: getErrorMessage(error) }
  }
}

export async function extendBookingHold(bookingId: string, days: 7 | 14 | 30, reason?: string) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to extend booking holds' }
  }

  if (!(reason || '').trim()) {
    return { error: 'Please record a reason for extending the hold' }
  }

  const { user } = await getCurrentUser()

  try {
    const result = await PrivateBookingService.extendHold(bookingId, days, user?.id, reason)

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'private_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'extend_booking_hold',
          days,
          reason,
          granted_expiry: result.newExpiry,
          capped_at_balance_due: result.capped,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for extendBookingHold', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId },
      })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    return result
  } catch (error: unknown) {
    logPrivateBookingActionError('Error extending booking hold', error, { bookingId, days })
    return { error: getErrorMessage(error) }
  }
}

// Apply booking-level discount
export async function applyBookingDiscount(bookingId: string, data: {
  discount_type: 'percent' | 'fixed'
  discount_amount: number
  discount_reason: string
}) {
  const [{ user }, canEdit, canManageDiscount] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'edit'),
    checkUserPermission('private_bookings', 'manage'),
  ])
  if (!canEdit && !canManageDiscount) {
    return { error: 'You do not have permission to update private bookings' }
  }

  try {
    const result = await PrivateBookingService.applyBookingDiscount(bookingId, data)

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'private_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'apply_booking_discount',
          discount_type: data.discount_type,
          discount_amount: data.discount_amount,
          discount_reason: data.discount_reason,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for applyBookingDiscount', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId },
      })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    return result.warning ? { success: true, warning: result.warning } : { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error applying discount: ', error)
    return { error: getErrorMessage(error) }
  }
}

export async function approveSms(smsId: string) {
  const [{ user }, canApprove] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'approve_sms'),
  ])

  if (!user) {
    return { error: 'Not authenticated' }
  }

  if (!canApprove) {
    return { error: 'Insufficient permissions' }
  }

  try {
    await SmsQueueService.approveSms(smsId, user.id)
    revalidatePath('/private-bookings/sms-queue')
    return { success: true }
  } catch (error: unknown) {
    logger.error('Error approving SMS queue item', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { smsId }
    })
    return { error: getErrorMessage(error) }
  }
}

export async function rejectSms(smsId: string) {
  const [{ user }, canApprove] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'approve_sms'),
  ])

  if (!user) {
    return { error: 'Not authenticated' }
  }

  if (!canApprove) {
    return { error: 'Insufficient permissions' }
  }

  try {
    await SmsQueueService.rejectSms(smsId, user.id)
    revalidatePath('/private-bookings/sms-queue')
    return { success: true }
  } catch (error: unknown) {
    logger.error('Error rejecting SMS queue item', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { smsId }
    })
    return { error: getErrorMessage(error) }
  }
}

export async function sendApprovedSms(smsId: string) {
  // Gated on approve_sms. The previous pair, private_bookings.send and
  // private_bookings.manage, does not exist in the permissions table, so this
  // action and the Send Now button it backs were refused for every account
  // including super_admin, and approved private-booking SMS could never be sent.
  const [{ user }, canSend, canManageSend] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'approve_sms'),
    checkUserPermission('private_bookings', 'manage'),
  ])

  if (!user) {
    return { error: 'Not authenticated' }
  }

  if (!canSend && !canManageSend) {
    return { error: 'Insufficient permissions' }
  }

  try {
    const result = await SmsQueueService.sendApprovedSms(smsId)
    revalidatePath('/private-bookings/sms-queue')
    if (result?.logFailure) {
      logger.error('Approved private booking SMS sent but outbound message logging failed', {
        metadata: {
          smsId,
          code: result.code ?? null
        }
      })
    }
    return { ...result, error: null }
  } catch (error: unknown) {
    logger.error('Error sending approved SMS queue item', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { smsId }
    })
    return { success: false, error: getErrorMessage(error) }
  }
}

// Venue Space Management
// SOP + optional pricing columns (VAT, whole-venue flag, minimum hours, setup
// fee, display order) live outside the base service mapping, so persist them
// here in a single follow-up update on the same row. Hire rates are stored net;
// vat_rate is applied on top at display/invoicing time.
type VenueSpaceSopColumns = {
  vat_rate: number
  blocks_all_spaces: boolean
  minimum_hours?: number
  setup_fee?: number
  display_order?: number
}

async function persistVenueSpaceSopColumns(spaceId: string, sop: VenueSpaceSopColumns) {
  const admin = createAdminClient()
  const update: Record<string, number | boolean> = {
    vat_rate: sop.vat_rate,
    blocks_all_spaces: sop.blocks_all_spaces,
  }
  if (sop.minimum_hours !== undefined) update.minimum_hours = sop.minimum_hours
  if (sop.setup_fee !== undefined) update.setup_fee = sop.setup_fee
  if (sop.display_order !== undefined) update.display_order = sop.display_order

  const { error } = await admin
    .from('venue_spaces')
    .update(update)
    .eq('id', spaceId)
  if (error) {
    throw new Error(error.message || 'Failed to save venue space settings')
  }
}

export async function createVenueSpace(data: {
  name: string
  capacity: number
  capacity_standing: number
  hire_cost: number
  description?: string | null
  vat_rate?: number
  blocks_all_spaces?: boolean
  minimum_hours?: number
  setup_fee?: number
  display_order?: number
  is_active: boolean
}) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_spaces')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    const inserted = await PrivateBookingService.createVenueSpace(
      data,
      user.id,
      user.email || undefined
    )
    if (inserted?.id) {
      await persistVenueSpaceSopColumns(inserted.id, {
        vat_rate: data.vat_rate ?? 20,
        blocks_all_spaces: data.blocks_all_spaces ?? false,
        minimum_hours: data.minimum_hours,
        setup_fee: data.setup_fee,
        display_order: data.display_order,
      })
    }
    revalidatePath('/private-bookings/settings/spaces')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error creating venue space:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function updateVenueSpace(id: string, data: {
  name: string
  capacity: number
  capacity_standing: number
  hire_cost: number
  description?: string | null
  vat_rate?: number
  blocks_all_spaces?: boolean
  minimum_hours?: number
  setup_fee?: number
  display_order?: number
  is_active: boolean
}) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_spaces')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    await PrivateBookingService.updateVenueSpace(id, data, user.id, user.email || undefined)
    await persistVenueSpaceSopColumns(id, {
      vat_rate: data.vat_rate ?? 20,
      blocks_all_spaces: data.blocks_all_spaces ?? false,
      minimum_hours: data.minimum_hours,
      setup_fee: data.setup_fee,
      display_order: data.display_order,
    })
    revalidatePath('/private-bookings/settings/spaces')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating venue space:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function deleteVenueSpace(id: string) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_spaces')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    await PrivateBookingService.deleteVenueSpace(id, user.id, user.email || undefined)
    revalidatePath('/private-bookings/settings/spaces')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error deleting venue space:', error)
    return { error: getErrorMessage(error) }
  }
}

// Catering Package Management
type CateringPackageCategory = 'food' | 'drink' | 'addon' | 'self_catering' | 'other'

// SOP columns (VAT + waiver/allergy/seasonal flags) live outside the base
// service mapping, so persist them here in a single follow-up update on the
// same row the service just wrote. Prices are stored net; vat_rate is applied
// on top at display/invoicing time.
async function persistCateringSopColumns(
  packageId: string,
  sop: {
    vat_rate: number
    requires_waiver: boolean
    requires_allergy_capture: boolean
    seasonal: boolean
  }
) {
  const admin = createAdminClient()
  const { error } = await admin
    .from('catering_packages')
    .update({
      vat_rate: sop.vat_rate,
      requires_waiver: sop.requires_waiver,
      requires_allergy_capture: sop.requires_allergy_capture,
      seasonal: sop.seasonal,
    })
    .eq('id', packageId)
  if (error) {
    throw new Error(error.message || 'Failed to save catering package settings')
  }
}

export async function createCateringPackage(data: {
  name: string
  serving_style: string
  category: CateringPackageCategory
  per_head_cost: number
  pricing_model?: 'per_head' | 'total_value'
  minimum_order?: number | null
  summary?: string | null
  includes?: string | null
  served?: string | null
  good_to_know?: string | null
  guest_description?: string | null
  dietary_notes?: string | null
  vat_rate?: number
  requires_waiver?: boolean
  requires_allergy_capture?: boolean
  seasonal?: boolean
  is_active: boolean
}) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_catering')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    const inserted = await PrivateBookingService.createCateringPackage(
      data,
      user.id,
      user.email || undefined
    )
    if (inserted?.id) {
      await persistCateringSopColumns(inserted.id, {
        vat_rate: data.vat_rate ?? 20,
        requires_waiver: data.requires_waiver ?? false,
        requires_allergy_capture: data.requires_allergy_capture ?? false,
        seasonal: data.seasonal ?? false,
      })
    }
    revalidatePath('/private-bookings/settings/catering')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error creating catering package:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function updateCateringPackage(id: string, data: {
  name: string
  serving_style: string
  category: CateringPackageCategory
  per_head_cost: number
  pricing_model?: 'per_head' | 'total_value'
  minimum_order?: number | null
  summary?: string | null
  includes?: string | null
  served?: string | null
  good_to_know?: string | null
  guest_description?: string | null
  dietary_notes?: string | null
  vat_rate?: number
  requires_waiver?: boolean
  requires_allergy_capture?: boolean
  seasonal?: boolean
  is_active: boolean
}) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_catering')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    const { data: before, error: beforeError } = await createAdminClient()
      .from('catering_packages')
      .select('requires_waiver')
      .eq('id', id)
      .maybeSingle()
    if (beforeError) throw new Error(beforeError.message)
    await PrivateBookingService.updateCateringPackage(
      id,
      data,
      user.id,
      user.email || undefined
    )
    const requiresWaiver = data.requires_waiver ?? false
    await persistCateringSopColumns(id, {
      vat_rate: data.vat_rate ?? 20,
      requires_waiver: requiresWaiver,
      requires_allergy_capture: data.requires_allergy_capture ?? false,
      seasonal: data.seasonal ?? false,
    })
    revalidatePath('/private-bookings/settings/catering')
    // The food agreement follows the flag on every live booking using this package.
    if ((before?.requires_waiver === true) !== requiresWaiver) {
      const { failed } = await reconcileWaiverForPackage(id, user.id)
      if (failed > 0) {
        return {
          success: true,
          warning: `Saved, but ${failed} booking${failed === 1 ? '' : 's'} using this package could not be updated for the food agreement. Open them and save to retry.`,
        }
      }
    }
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating catering package:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function deleteCateringPackage(id: string) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_catering')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    await PrivateBookingService.deleteCateringPackage(id, user.id, user.email || undefined)
    revalidatePath('/private-bookings/settings/catering')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error deleting catering package:', error)
    return { error: getErrorMessage(error) }
  }
}

// Booking Items Management
async function getBookingItems(bookingId: string) {
  const canView = await checkUserPermission('private_bookings', 'view')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canView) {
    return { error: 'You do not have permission to view private bookings' }
  }

  const supabase = await createClient()

  const { data, error } = await supabase
    .from('private_booking_items')
    .select(`
      *,
      space:venue_spaces(*),
      package:catering_packages(*),
      vendor:vendors(*)
    `)
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: true })

  if (error) {
    logPrivateBookingActionError('Error fetching booking items:', error)
    return { error: getErrorMessage(error) }
  }

  return { data }
}

export async function addBookingItem(data: {
  booking_id: string
  item_type: 'space' | 'catering' | 'vendor' | 'other'
  space_id?: string | null
  package_id?: string | null
  vendor_id?: string | null
  description: string
  quantity: number
  unit_price: number
  discount_value?: number
  discount_type?: 'percent' | 'fixed'
  notes?: string | null
}) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to modify private bookings' }
  }

  const { user } = await getCurrentUser()

  try {
    const result = await PrivateBookingService.addBookingItem({
      booking_id: data.booking_id,
      item_type: data.item_type,
      space_id: data.space_id,
      package_id: data.package_id,
      vendor_id: data.vendor_id,
      description: data.description,
      quantity: data.quantity,
      unit_price: data.unit_price,
      discount_value: data.discount_value,
      discount_type: data.discount_type,
      notes: data.notes
    });

    // Items drive the booking total and therefore the contract, so who added
    // what has to be reconstructable. Audited against the booking because the
    // service does not return the new item id.
    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'create',
        resource_type: 'private_booking_item',
        resource_id: data.booking_id,
        operation_status: 'success',
        additional_info: {
          action: 'add_booking_item',
          booking_id: data.booking_id,
          item_type: data.item_type,
          description: data.description,
          quantity: data.quantity,
          unit_price: data.unit_price,
          discount_type: data.discount_type,
          discount_value: data.discount_value,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for addBookingItem', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId: data.booking_id },
      })
    }

    // A room added may be what a paid draft was waiting for. Never fails the add.
    if (data.item_type === 'space') {
      await recheckConfirmation(data.booking_id, 'room_added', { performedByUserId: user?.id })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${data.booking_id}`)
    revalidateTag('dashboard', { expire: 0 })
    return result.warning ? { success: true, warning: result.warning } : { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error adding booking item:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function updateBookingItem(itemId: string, data: {
  description?: string
  quantity?: number
  unit_price?: number
  discount_value?: number
  discount_type?: 'percent' | 'fixed'
  notes?: string | null
}) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to modify private bookings' }
  }

  const { user } = await getCurrentUser()

  try {
    const result = await PrivateBookingService.updateBookingItem(itemId, data);

    // Revalidate the booking pages
    const bookingId = result.bookingId;

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'private_booking_item',
        resource_id: itemId,
        operation_status: 'success',
        additional_info: {
          action: 'update_booking_item',
          booking_id: bookingId,
          // Only the fields the caller actually sent are recorded, so the trail
          // shows what was changed rather than the whole row.
          changes: data,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for updateBookingItem', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId, itemId },
      })
    }

    // A changed line (a room's quantity, say) can change whether the guests fit. Never fails the save.
    await recheckConfirmation(bookingId, 'item_changed', { performedByUserId: user?.id })

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    return result.warning ? { success: true, warning: result.warning } : { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating booking item:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function deleteBookingItem(itemId: string) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to modify private bookings' }
  }

  const { user } = await getCurrentUser()

  try {
    const result = await PrivateBookingService.deleteBookingItem(itemId);

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'delete',
        resource_type: 'private_booking_item',
        resource_id: itemId,
        operation_status: 'success',
        additional_info: {
          action: 'delete_booking_item',
          booking_id: result.bookingId,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for deleteBookingItem', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId: result.bookingId, itemId },
      })
    }

    // Removing a room can leave the guests fitting. Never fails the delete.
    await recheckConfirmation(result.bookingId, 'item_removed', { performedByUserId: user?.id })

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${result.bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    return result.warning ? { success: true, warning: result.warning } : { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error deleting booking item:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function reorderBookingItems(bookingId: string, orderedIds: string[]) {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to modify private bookings' }
  }

  const { user } = await getCurrentUser()

  try {
    await PrivateBookingService.reorderBookingItems(bookingId, orderedIds);

    try {
      await logAuditEvent({
        user_id: user?.id,
        operation_type: 'update',
        resource_type: 'private_booking_item',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'reorder_booking_items',
          booking_id: bookingId,
          // Order matters on the contract and the event sheet, so keep the
          // sequence that was applied.
          ordered_item_ids: orderedIds,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for reorderBookingItems', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId },
      })
    }

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidateTag('dashboard', { expire: 0 })
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating booking item order:', error)
    return { error: getErrorMessage(error) }
  }
}

// Vendor Management
export async function createVendor(data: {
  name: string
  vendor_type: string
  contact_name?: string | null
  phone?: string | null
  email?: string | null
  website?: string | null
  typical_rate?: number | null
  notes?: string | null
  is_preferred: boolean
  is_active: boolean
}) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_vendors')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  if (!ALLOWED_VENDOR_TYPES.includes(data.vendor_type as (typeof ALLOWED_VENDOR_TYPES)[number])) {
    return { error: 'Invalid vendor type provided' }
  }

  try {
    await PrivateBookingService.createVendor(data, user.id, user.email || undefined)
    revalidatePath('/private-bookings/settings/vendors')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error creating vendor:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function updateVendor(id: string, data: {
  name: string
  vendor_type: string
  contact_name?: string | null
  phone?: string | null
  email?: string | null
  website?: string | null
  typical_rate?: number | null
  notes?: string | null
  is_preferred: boolean
  is_active: boolean
}) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_vendors')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  if (!ALLOWED_VENDOR_TYPES.includes(data.vendor_type as (typeof ALLOWED_VENDOR_TYPES)[number])) {
    return { error: 'Invalid vendor type provided' }
  }

  try {
    await PrivateBookingService.updateVendor(id, data, user.id, user.email || undefined)
    revalidatePath('/private-bookings/settings/vendors')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error updating vendor:', error)
    return { error: getErrorMessage(error) }
  }
}

export async function deleteVendor(id: string) {
  const refusal = readOnlyRefusal('privateHire')
  if (refusal) return { error: refusal }
  const permission = await requirePrivateBookingsPermission('manage_vendors')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { user } = permission

  try {
    await PrivateBookingService.deleteVendor(id, user.id, user.email || undefined)
    revalidatePath('/private-bookings/settings/vendors')
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error deleting vendor:', error)
    return { error: getErrorMessage(error) }
  }
}

// Create a PayPal order for a private booking deposit
export async function createDepositPaymentOrder(
  bookingId: string
): Promise<{ success?: boolean; approveUrl?: string; orderId?: string; error?: string }> {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  const canManageDeposits = await checkUserPermission('private_bookings', 'manage_deposits')
  if (!canManageDeposits) {
    return { error: 'You do not have permission to manage deposits' }
  }

  // Fetch the booking using admin client (service role) to avoid RLS issues during write
  const admin = createAdminClient()
  const { data: booking, error: fetchError } = await admin
    .from('private_bookings')
    .select('id, deposit_amount, event_date, event_type, customer_name, customer_first_name, contact_email, status, deposit_paid_date, paypal_deposit_order_id')
    .eq('id', bookingId)
    .maybeSingle()

  if (fetchError) {
    logger.error('Error fetching booking for PayPal deposit order', {
      error: fetchError,
      metadata: { bookingId }
    })
    return { error: 'Failed to load booking' }
  }

  if (!booking) {
    return { error: 'Booking not found' }
  }

  if (booking.status === 'cancelled' || booking.status === 'completed') {
    return { error: 'Deposits can only be recorded against draft or confirmed bookings' }
  }

  if (booking.deposit_paid_date) {
    return { error: 'Deposit has already been paid for this booking' }
  }

  const depositAmount = typeof booking.deposit_amount === 'number' ? booking.deposit_amount : 0
  if (depositAmount <= 0) {
    return { error: 'No deposit amount set for this booking' }
  }

  // If an order already exists, attempt to reuse it
  if (booking.paypal_deposit_order_id) {
    try {
      const existingOrder = await getPayPalOrder(booking.paypal_deposit_order_id)
      const existingOrderAmount = getPayPalOrderAmount(existingOrder)
      const existingOrderCurrency = getPayPalOrderCurrency(existingOrder)
      // If order is still CREATED or APPROVED, return its approve URL
      if (
        (existingOrder?.status === 'CREATED' || existingOrder?.status === 'APPROVED') &&
        existingOrderAmount !== null &&
        amountsMatch(existingOrderAmount, depositAmount) &&
        existingOrderCurrency === PAYPAL_DEFAULT_CURRENCY
      ) {
        const approveUrl =
          existingOrder.links?.find((l: { rel: string; href: string }) => l.rel === 'payer-action')?.href ||
          existingOrder.links?.find((l: { rel: string; href: string }) => l.rel === 'approve')?.href
        if (approveUrl) {
          return { success: true, approveUrl, orderId: booking.paypal_deposit_order_id }
        }
      }
      if (
        existingOrderAmount !== null &&
        (!amountsMatch(existingOrderAmount, depositAmount) || existingOrderCurrency !== PAYPAL_DEFAULT_CURRENCY)
      ) {
        await settleWrite(
          admin
            .from('private_bookings')
            .update({ paypal_deposit_order_id: null, updated_at: new Date().toISOString() })
            .eq('id', bookingId),
          {
            table: 'private_bookings',
            what: 'Clearing the stale PayPal deposit order',
            ids: { bookingId, staleOrderId: booking.paypal_deposit_order_id },
          }
        )
      }
      // Order is no longer usable — fall through to create a new one
    } catch (lookupError) {
      logger.error('Failed to look up existing PayPal deposit order; will create a new one', {
        error: lookupError instanceof Error ? lookupError : new Error(String(lookupError)),
        metadata: { bookingId, orderId: booking.paypal_deposit_order_id }
      })
    }
  }

  try {
    const appUrl = getAppUrl()
    const result = await createSimplePayPalOrder({
      customId: `pb-deposit-${bookingId}`,
      reference: bookingId,
      description: paypalDepositDescription(booking),
      amount: depositAmount,
      returnUrl: `${appUrl}/private-bookings/${bookingId}?paypal_return=deposit`,
      cancelUrl: `${appUrl}/private-bookings/${bookingId}?paypal_cancel=deposit`,
      currency: 'GBP',
      brandName: 'The Anchor',
      requestId: `pb-deposit-${bookingId}`,
    })

    // Persist the order ID so we can re-use or track it
    const { error: updateError } = await admin
      .from('private_bookings')
      .update({ paypal_deposit_order_id: result.orderId })
      .eq('id', bookingId)

    if (updateError) {
      logger.error('Failed to persist paypal_deposit_order_id on booking', {
        error: updateError,
        metadata: { bookingId, orderId: result.orderId }
      })
      // Non-fatal: the payment link is still valid even if we couldn't persist the order ID
    }

    return { success: true, approveUrl: result.approveUrl, orderId: result.orderId }
  } catch (error: unknown) {
    logger.error('Error creating PayPal deposit order', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId }
    })
    return { error: getErrorMessage(error) }
  }
}

// Capture a PayPal deposit payment after the customer approves it
export async function captureDepositPayment(
  bookingId: string,
  orderId: string
): Promise<{ success?: boolean; error?: string; warning?: string }> {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  const canManageDeposits = await checkUserPermission('private_bookings', 'manage_deposits')
  if (!canManageDeposits) {
    return { error: 'You do not have permission to manage deposits' }
  }

  const admin = createAdminClient()
  const { data: booking, error: fetchError } = await admin
    .from('private_bookings')
    .select('id, deposit_amount, deposit_paid_date, paypal_deposit_order_id, status, customer_first_name, customer_name, event_date, event_type, contact_email, contact_phone, customer_id, calendar_event_id, balance_due_date, total_amount')
    .eq('id', bookingId)
    .maybeSingle()

  if (fetchError) {
    logger.error('Error fetching booking for PayPal deposit capture', {
      error: fetchError,
      metadata: { bookingId }
    })
    return { error: 'Failed to load booking' }
  }

  if (!booking) {
    return { error: 'Booking not found' }
  }

  if (booking.paypal_deposit_order_id !== orderId) {
    return { error: 'Order ID does not match this booking' }
  }

  // BK-063: checked before PayPal is asked to take anything, as order creation already is.
  if (booking.status === 'cancelled' || booking.status === 'completed') {
    return { error: `This booking is ${booking.status}, so the deposit was not taken.` }
  }

  if (booking.deposit_paid_date) {
    // Already captured — idempotent success
    return { success: true }
  }

  try {
    const expectedAmount = Number(booking.deposit_amount ?? 0)
    if (expectedAmount <= 0) {
      return { error: 'No deposit is required for this booking' }
    }

    const order = await getPayPalOrder(orderId)
    const orderAmount = getPayPalOrderAmount(order)
    const orderCurrency = getPayPalOrderCurrency(order)
    if (
      orderAmount === null ||
      !amountsMatch(orderAmount, expectedAmount) ||
      orderCurrency !== PAYPAL_DEFAULT_CURRENCY
    ) {
      logger.error('PayPal order amount mismatch before capture', {
        metadata: { bookingId, orderId, orderAmount, orderCurrency, expectedAmount, expectedCurrency: PAYPAL_DEFAULT_CURRENCY }
      })
      return { error: `Payment amount mismatch: PayPal order is not for the expected £${expectedAmount.toFixed(2)} deposit. Please create a fresh payment link.` }
    }

    const captureResult = await capturePayPalPayment(orderId, PAYPAL_DEFAULT_CURRENCY)

    // BK-019: only a COMPLETED capture records the deposit. A PENDING one is recorded by the
    // PAYMENT.CAPTURE.COMPLETED webhook when PayPal releases it; a refused one took no money.
    const captureOutcome = payPalCaptureOutcome(captureResult.captureStatus)
    if (captureOutcome !== 'completed') {
      logger.error('PayPal did not complete a private booking deposit capture', {
        error: new Error(`private_deposit_capture_${captureOutcome}`),
        metadata: { bookingId, orderId, captureId: captureResult.transactionId, captureStatus: captureResult.captureStatus, reason: captureResult.captureStatusReason },
      })
      try {
        await logAuditEvent({
          user_id: user.id,
          operation_type: 'paypal_capture',
          resource_type: 'private_booking',
          resource_id: bookingId,
          operation_status: 'failure',
          additional_info: {
            action: captureOutcome === 'pending' ? 'paypal_deposit_capture_pending' : 'paypal_deposit_capture_declined',
            order_id: orderId,
            capture_id: captureResult.transactionId,
            capture_status: captureResult.captureStatus,
            capture_status_reason: captureResult.captureStatusReason,
          },
        })
      } catch (auditError) {
        logger.error('Failed to log unfinished PayPal deposit capture', {
          error: auditError instanceof Error ? auditError : new Error(String(auditError)),
          metadata: { bookingId },
        })
      }
      return {
        error: captureOutcome === 'pending'
          ? 'PayPal is holding this payment for review, so the deposit has not been recorded yet. It will be recorded automatically when PayPal completes it. Do not take the deposit again.'
          : 'PayPal did not take this payment, so no deposit has been recorded.',
      }
    }

    // SEC-3: Validate captured amount matches expected deposit
    const capturedAmount = parseFloat(captureResult.amount)
    if (!amountsMatch(capturedAmount, expectedAmount)) {
      logger.error('PayPal capture amount mismatch', {
        metadata: { bookingId, orderId, capturedAmount, expectedAmount }
      })
      return { error: `Payment amount mismatch: captured £${capturedAmount.toFixed(2)} but expected £${expectedAmount.toFixed(2)}. Please contact support.` }
    }

    // D15: Audit log BEFORE finalization so the capture attempt is recorded
    // even if finalizeDepositPayment throws
    try {
      await logAuditEvent({
        user_id: user.id,
        operation_type: 'paypal_capture',
        resource_type: 'private_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'paypal_deposit_capture_attempted',
          phase: 'pre_finalization',
          order_id: orderId,
          capture_id: captureResult.transactionId,
          amount: captureResult.amount,
          currency: captureResult.currency,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log pre-finalization audit event for PayPal deposit capture', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId }
      })
    }

    const finalizeResult = await finalizeDepositPayment({
      bookingId,
      amount: capturedAmount,
      method: 'paypal',
      paypalCaptureId: captureResult.transactionId,
      performedByUserId: user.id,
    }, admin)

    // Post-finalization audit log
    try {
      await logAuditEvent({
        user_id: user.id,
        operation_type: 'update',
        resource_type: 'private_booking',
        resource_id: bookingId,
        operation_status: 'success',
        additional_info: {
          action: 'paypal_deposit_captured',
          order_id: orderId,
          capture_id: captureResult.transactionId,
          amount: captureResult.amount,
        },
      })
    } catch (auditError) {
      logger.error('Failed to log audit event for PayPal deposit capture', {
        error: auditError instanceof Error ? auditError : new Error(String(auditError)),
        metadata: { bookingId }
      })
    }

    revalidatePath(`/private-bookings/${bookingId}`)
    revalidatePath('/private-bookings')
    revalidatePath('/events')
    revalidateTag('dashboard', { expire: 0 })
    if (finalizeResult.needsReview) {
      return {
        success: true,
        warning: 'PayPal took an amount that does not match the deposit this booking owes, so it was not recorded as the deposit. A manager has been told: refund the difference or correct the booking.',
      }
    }
    if (finalizeResult.paidAfterClose) {
      return {
        success: true,
        warning: 'The booking was closed while PayPal took this deposit. It is recorded on the booking for refunding, and a manager has been told.',
      }
    }
    // Review BK-005: say so when the money is in but the booking did not confirm.
    return finalizeResult.confirmationBlocked
      ? { success: true, warning: describeBlockedDeposit(finalizeResult.confirmationBlockedReasons ?? []) }
      : { success: true }
  } catch (error: unknown) {
    logger.error('Error capturing PayPal deposit payment', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId, orderId }
    })
    return { error: getErrorMessage(error) }
  }
}

/**
 * Resend a calendar invite (.ics) to the customer for a confirmed/completed booking.
 * Awaited — caller sees success/failure immediately.
 */
export async function resendCalendarInvite(
  bookingId: string
): Promise<{ success?: boolean; error?: string }> {
  const canEdit = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canEdit) {
    return { error: 'You do not have permission to perform this action' }
  }

  const { user } = await getCurrentUser()
  if (!user) {
    return { error: 'Not authenticated' }
  }

  // Fetch the booking fields needed for the invite
  const admin = createAdminClient()
  const { data: booking, error: fetchError } = await admin
    .from('private_bookings')
    .select(
      'id, customer_id, contact_email, customer_first_name, customer_last_name, customer_name, event_date, start_time, end_time, end_time_next_day, event_type, guest_count, status, date_tbd, internal_notes, updated_at'
    )
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { error: 'Booking not found' }
  }

  if (!booking.contact_email) {
    return { error: 'This booking has no contact email address' }
  }

  if (booking.status !== 'confirmed' && booking.status !== 'completed') {
    return { error: 'Calendar invites can only be sent for confirmed or completed bookings' }
  }

  // Staff pressed a button, so they are told what actually happened. This used to report success
  // whatever the send did, because the sender swallowed its own failures (review PB-11).
  let inviteResult: Awaited<ReturnType<typeof sendBookingCalendarInvite>>
  try {
    inviteResult = await sendBookingCalendarInvite(booking)
  } catch (e) {
    logPrivateBookingActionError('Error sending calendar invite', e, { bookingId })
    return { error: 'Failed to send the calendar invite. Please try again.' }
  }

  if (!inviteResult.sent) {
    if (inviteResult.reason === 'date_to_be_confirmed') {
      return { error: "This booking has no date yet, so there is nothing to put in the guest's calendar. Set the date first." }
    }
    if (inviteResult.reason === 'no_email') {
      return { error: 'This booking has no contact email address' }
    }
    logPrivateBookingActionError('Calendar invite email failed', new Error(inviteResult.error), { bookingId })
    return { error: 'The calendar invite was not sent. Please try again.' }
  }

  try {
    await logAuditEvent({
      user_id: user.id,
      operation_type: 'calendar_invite_resent',
      resource_type: 'private_booking',
      resource_id: bookingId,
      operation_status: 'success',
    })
  } catch (auditError) {
    logger.error('Failed to log audit event for calendar invite resend', {
      error: auditError instanceof Error ? auditError : new Error(String(auditError)),
      metadata: { bookingId },
    })
  }

  revalidatePath(`/private-bookings/${bookingId}`)
  return { success: true }
}

/**
 * Generates a shareable, read-only customer portal link for a private booking.
 * The link embeds an HMAC-signed token — no login required for the customer.
 * Requires the caller to be able to edit bookings or manage deposits.
 */
export async function getBookingPortalLink(
  bookingId: string
): Promise<{ success?: boolean; url?: string; error?: string }> {
  const { user } = await getCurrentUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  // Generating a portal link exposes booking data to an external party via a
  // public URL. This is a write-like operation (sharing data outside the app),
  // so it requires edit/manage permission. Deposit managers may also share it
  // because this is the stable, scanner-safe customer payment link.
  const hasPermission = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
    || await checkUserPermission('private_bookings', 'manage_deposits')
  if (!hasPermission) {
    return { error: 'Insufficient permissions' }
  }

  const { data: linkBooking, error: linkBookingError } = await createAdminClient()
    .from('private_bookings')
    .select('id, customer_id, event_date, date_tbd')
    .eq('id', bookingId)
    .maybeSingle()
  if (linkBookingError) return { error: 'Could not read the booking. Please try again.' }
  if (!linkBooking) return { error: 'Booking not found' }

  // Short, and ending 30 days after the event (BK-172, BK-204).
  const url = await privateBookingPortalLink(linkBooking)
  if (!url) return { error: 'The link could not be made (the app URL is not an http or https address).' }

  return { success: true, url }
}

/**
 * Switch off every booking page link this booking has had, for a link that was forwarded or
 * leaked, and make a new one for staff to send (BK-204). Links issued from now on work; earlier
 * ones show the expired-link page. Audited. Nothing is sent to the guest from here: the new link
 * is returned to copy, and the next deposit or balance email carries a working one too.
 */
export async function revokeBookingPortalLinks(
  bookingId: string
): Promise<{ success?: boolean; url?: string; error?: string }> {
  if (!z.string().uuid().safeParse(bookingId).success) return { error: 'Booking not found' }
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Not authenticated' }

  const hasPermission = await checkUserPermission('private_bookings', 'edit')
    || await checkUserPermission('private_bookings', 'manage')
  if (!hasPermission) return { error: 'Insufficient permissions' }

  const admin = createAdminClient()
  const revokedAt = new Date().toISOString()
  const { data: revoked, error: revokeError } = await admin
    .from('private_bookings')
    .update({ portal_links_revoked_at: revokedAt, updated_at: revokedAt })
    .eq('id', bookingId)
    .select('id, customer_id, event_date, date_tbd')
    .maybeSingle()
  if (revokeError) {
    logger.error('Switching off private booking page links failed', {
      error: new Error(revokeError.message),
      metadata: { bookingId },
    })
    return { error: 'The old links could not be switched off. Please try again.' }
  }
  if (!revoked) return { error: 'Booking not found' }

  const { error: auditError } = await admin.from('private_booking_audit').insert({
    booking_id: bookingId,
    action: 'portal_links_revoked',
    performed_by: user.id,
    metadata: { revoked_at: revokedAt },
  })
  if (auditError) {
    logger.error('Could not record switching off private booking page links', {
      error: new Error(auditError.message),
      metadata: { bookingId },
    })
  }
  await logAuditEvent({
    user_id: user.id,
    operation_type: 'update',
    resource_type: 'private_booking',
    resource_id: bookingId,
    operation_status: 'success',
    additional_info: { action: 'portal_links_revoked', revoked_at: revokedAt },
  })

  // Issued strictly after the switch-off, so it opens the booking and differs from every link
  // issued before it, even within the same millisecond.
  const url = await privateBookingPortalLink(revoked, { issuedAfterMs: Date.parse(revokedAt) })
  revalidatePath(`/private-bookings/${bookingId}`)
  if (!url) return { success: true, error: 'The old links are off, but a new one could not be made (the app URL is not an http or https address).' }
  return { success: true, url }
}

const confirmDepositInputSchema = z.object({
  bookingId: z.string().uuid('Booking not found'),
  amount: z.coerce
    .number({ invalid_type_error: 'Enter the deposit amount' })
    .finite('Enter the deposit amount')
    .positive('Enter a deposit amount greater than £0. To waive the deposit, set it to £0 with a waiver instead.')
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, 'Enter the deposit in pounds and pence'),
  reductionReason: z.string().trim().max(500).optional(),
})

export type ConfirmPrivateBookingDepositResult = {
  success?: boolean
  error?: string
  data?: {
    status: 'sent' | 'already_confirmed'
    channel: 'email' | 'sms' | null
    message: string
  }
}

/**
 * Confirm deposit (owner decision, 11 September 2026): staff confirm the amount and the
 * guest gets one deposit request, by email (text when there is no usable email address), saying
 * it can be paid in cash at the bar or by PayPal, with the link. For staff who manage deposits,
 * the permission that governs private booking payments. A reduction below the £250 standard needs
 * the General Manager override and a reason, as it does when the booking is created.
 *
 * Nothing is ever reported as sent unless it reached the guest: when nothing did, the error says
 * why and the deposit stays to be confirmed.
 */
export async function confirmPrivateBookingDeposit(
  bookingId: string,
  input: { amount: number | string; reductionReason?: string }
): Promise<ConfirmPrivateBookingDepositResult> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Not authenticated' }

  const [canManageDeposits, canManage] = await Promise.all([
    checkUserPermission('private_bookings', 'manage_deposits'),
    checkUserPermission('private_bookings', 'manage'),
  ])
  if (!canManageDeposits && !canManage) {
    return { error: 'You do not have permission to confirm deposits' }
  }

  const parsed = confirmDepositInputSchema.safeParse({
    bookingId,
    amount: typeof input.amount === 'string' ? input.amount.trim() : input.amount,
    reductionReason: input.reductionReason,
  })
  if (!parsed.success) {
    return { error: parsed.error.errors[0]?.message ?? 'Check the deposit amount' }
  }
  const { amount, reductionReason } = parsed.data

  // SOP §12: the £250 standard deposit may only be reduced by a General Manager, with a reason.
  if (amount < 250) {
    if (!(await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION))) {
      return { error: 'Deposit reductions need General Manager override permission' }
    }
    if (!reductionReason) {
      return { error: 'Reducing the deposit below £250 requires a reason (General Manager discretion)' }
    }
  }

  // Confirming the deposit sends the contract when it has not gone yet (owner decision D25,
  // review BK-006), so it needs the same permission as Email Contract.
  const canSendContract =
    (await checkUserPermission('private_bookings', 'generate_contracts')) || canManage

  let outcome: ConfirmDepositOutcome
  try {
    outcome = await confirmDeposit({ bookingId, amount, confirmedBy: user.id, canSendContract })
  } catch (error: unknown) {
    logPrivateBookingActionError('Error confirming private booking deposit', error, { bookingId })
    return {
      error: error instanceof DepositConfirmationError
        ? error.message
        : 'The deposit could not be confirmed, so nothing was sent. Please try again.',
    }
  }

  try {
    await logAuditEvent({
      user_id: user.id,
      operation_type: 'update',
      resource_type: 'private_booking',
      resource_id: bookingId,
      operation_status: outcome.status === 'not_sent' ? 'failure' : 'success',
      additional_info: {
        action: 'confirm_deposit',
        outcome: outcome.status,
        amount,
        ...(amount < 250 ? { deposit_reduced_to: amount, deposit_reduction_reason: reductionReason } : {}),
        ...(outcome.status === 'sent'
          ? { channel: outcome.channel, hold_expiry: outcome.holdExpiry, email_error: outcome.emailError }
          : {}),
        ...(outcome.status === 'not_sent' ? { reason: outcome.reason, restored: outcome.restored } : {}),
        ...(outcome.contract ? { contract: outcome.contract } : {}),
      },
    })
  } catch (auditError) {
    logger.error('Failed to log audit event for confirmPrivateBookingDeposit', {
      error: auditError instanceof Error ? auditError : new Error(String(auditError)),
      metadata: { bookingId },
    })
  }

  revalidatePath('/private-bookings')
  revalidatePath(`/private-bookings/${bookingId}`)
  revalidateTag('dashboard', { expire: 0 })

  if (outcome.status === 'not_sent') {
    return { error: outcome.message }
  }
  return {
    success: true,
    data: {
      status: outcome.status,
      channel: outcome.status === 'sent' ? outcome.channel : null,
      message: outcome.message,
    },
  }
}

/**
 * Record a deposit payment link send, whichever way it went.
 *
 * Both places the neighbouring actions write to, so the send is visible where staff already look:
 * `audit_logs` through logAuditEvent, as confirmPrivateBookingDeposit does, and a
 * `private_booking_audit` row so it appears on the booking timeline, as sendPrivateBookingEmail
 * does. A failed send is recorded too: a guest with no payment link and a hold running down is
 * exactly the state someone will need to reconstruct later (review PB-11).
 *
 * No personal data in either payload. The address is already on the booking and in the email log,
 * so the row carries the order id and the amount, and on a failure the provider's error, the same
 * fields the neighbours keep.
 *
 * Never throws. An audit write that fails must not turn a delivered email into a reported failure,
 * so both writes are logged and swallowed, as the neighbours do.
 */
async function recordDepositPaymentLinkSend(input: {
  admin: ReturnType<typeof createAdminClient>
  bookingId: string
  userId: string
  orderId: string
  amount: number
  sent: boolean
  error?: string
}): Promise<void> {
  const { admin, bookingId, userId, orderId, amount, sent, error } = input

  try {
    await logAuditEvent({
      user_id: userId,
      operation_type: 'update',
      resource_type: 'private_booking',
      resource_id: bookingId,
      operation_status: sent ? 'success' : 'failure',
      additional_info: {
        action: 'send_deposit_payment_link',
        outcome: sent ? 'sent' : 'not_sent',
        channel: 'email',
        amount,
        paypal_order_id: orderId,
        ...(sent ? {} : { email_error: error ?? 'Unknown email error' }),
      },
    })
  } catch (auditError) {
    logger.error('Failed to log audit event for sendDepositPaymentLink', {
      error: auditError instanceof Error ? auditError : new Error(String(auditError)),
      metadata: { bookingId, orderId },
    })
  }

  const { error: timelineError } = await admin.from('private_booking_audit').insert({
    booking_id: bookingId,
    action: sent ? 'email_sent' : 'email_failed',
    field_name: 'email',
    new_value: 'private_booking_deposit_payment_link',
    metadata: {
      description: sent
        ? 'Sent the deposit payment link by email.'
        : `The deposit payment link email failed (${error ?? 'unknown error'}), so the guest has no link.`,
      trigger: 'staff_send_deposit_payment_link',
      paypal_order_id: orderId,
      error: sent ? null : error ?? 'Unknown email error',
    },
    performed_by: userId,
  })
  if (timelineError) {
    logger.error('Deposit payment link timeline row not written', {
      error: new Error(timelineError.message),
      metadata: { bookingId, orderId },
    })
  }
}

/**
 * Create a PayPal deposit payment order and email the approve link directly to the customer.
 * Staff-initiated, not automated.
 */
export async function sendDepositPaymentLink(
  bookingId: string
): Promise<{ success?: boolean; error?: string }> {
  const { user } = await getCurrentUser()

  if (!user) return { error: 'Not authenticated' }

  const canManageDeposits = await checkUserPermission('private_bookings', 'manage_deposits')
  if (!canManageDeposits) return { error: 'You do not have permission to manage deposits' }

  const admin = createAdminClient()
  const { data: booking, error: fetchError } = await admin
    .from('private_bookings')
    // date_tbd and internal_notes: a booking with no date yet must not be emailed the placeholder
    // date it was created with (review PB-1).
    // contract_sent_at and contract_accepted_at decide the terms wording in the email (BK-006).
    .select('id, customer_id, deposit_amount, deposit_paid_date, status, event_date, event_type, customer_first_name, customer_name, contact_email, date_tbd, internal_notes, contract_sent_at, contract_accepted_at')
    .eq('id', bookingId)
    .maybeSingle()

  if (fetchError) return { error: 'Failed to load booking' }
  if (!booking) return { error: 'Booking not found' }
  if (booking.status === 'cancelled' || booking.status === 'completed') return { error: 'Deposit payment links can only be sent for draft or confirmed bookings' }
  if (booking.deposit_paid_date) return { error: 'Deposit has already been paid' }

  const depositAmount = typeof booking.deposit_amount === 'number' ? booking.deposit_amount : 0
  if (depositAmount <= 0) return { error: 'No deposit amount set for this booking' }
  if (!booking.contact_email) return { error: 'No email address on file for this customer' }

  // Deposit confirmation (owner decision, 11 September 2026): the guest hears about a deposit only
  // through Confirm deposit, which sends the payment link with the request. While the amount is
  // still to be confirmed the link is not sent on its own.
  const { data: confirmation, error: confirmationError } = await admin
    .from('private_bookings')
    .select('deposit_confirmed_at, deposit_waived')
    .eq('id', bookingId)
    .maybeSingle()
  if (confirmationError || !confirmation) {
    return { error: 'Could not check whether the deposit has been confirmed, so no link was sent. Please try again.' }
  }
  if (isDepositAwaitingConfirmation({
    status: booking.status,
    deposit_amount: depositAmount,
    deposit_paid_date: booking.deposit_paid_date,
    deposit_waived: confirmation.deposit_waived,
    deposit_confirmed_at: confirmation.deposit_confirmed_at,
  })) {
    return { error: 'Confirm the deposit first. Confirming it sends the guest the deposit request with the payment link.' }
  }

  try {
    // PayPal sends the guest back to the full address (a short link cannot carry the query it
    // adds); the email shows the short one (BK-172). Both end 30 days after the event (BK-204).
    const portalToken = generateBookingToken(bookingId, { eventDate: booking.event_date, dateTbd: booking.date_tbd })
    const portalUrl = `${getAppUrl()}/booking-portal/${portalToken}`
    const portalPageLink = (await privateBookingPortalLink(booking)) ?? portalUrl

    const result = await createSimplePayPalOrder({
      customId: `pb-deposit-${bookingId}`,
      reference: bookingId,
      description: paypalDepositDescription(booking),
      amount: depositAmount,
      returnUrl: `${portalUrl}?payment_pending=1`,
      cancelUrl: `${portalUrl}`,
      currency: 'GBP',
      brandName: 'The Anchor',
      // Unique per-send so we always get a fresh PayPal link rather than reusing a stale one
      requestId: `pb-deposit-customer-${bookingId}-${Date.now()}`,
    })

    // Persist the latest order ID
    await settleWrite(
      admin
        .from('private_bookings')
        .update({ paypal_deposit_order_id: result.orderId })
        .eq('id', bookingId),
      {
        table: 'private_bookings',
        what: 'Saving the new PayPal deposit order',
        ids: { bookingId, orderId: result.orderId },
        note: 'the PayPal order itself was created',
      }
    )

    // The portal page must never create an order just because an email scanner
    // opened its link. The customer creates/reuses the order with an explicit
    // button press on the portal instead.
    const emailResult = await sendDepositPaymentLinkEmail(booking, result.approveUrl, portalPageLink)

    // Money path, so it fails closed: staff were told "Payment link sent to customer" while the
    // send had failed, the guest had no link and the hold ran down (review PB-11).
    if (!emailResult.sent) {
      logger.error('Deposit payment link email was not sent', {
        error: new Error(emailResult.error),
        metadata: { bookingId, orderId: result.orderId },
      })
      await recordDepositPaymentLinkSend({
        admin,
        bookingId,
        userId: user.id,
        orderId: result.orderId,
        amount: depositAmount,
        sent: false,
        error: emailResult.error,
      })
      return { error: 'The payment link email was not sent. Please try again, or send the booking portal link by hand.' }
    }

    logger.info('Deposit payment link sent to customer', { metadata: { bookingId, orderId: result.orderId } })
    await recordDepositPaymentLinkSend({
      admin,
      bookingId,
      userId: user.id,
      orderId: result.orderId,
      amount: depositAmount,
      sent: true,
    })
    revalidatePath(`/private-bookings/${bookingId}`)
    return { success: true }
  } catch (error: unknown) {
    logger.error('Error sending deposit payment link', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId }
    })
    return { error: error instanceof Error ? error.message : 'Failed to send payment link' }
  }
}

export async function editPrivateBookingPayment(
  formData: FormData
): Promise<{ success?: boolean; error?: string; warning?: string }> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Unauthorized' }

  const canEdit = await checkUserPermission('private_bookings', 'manage', user.id)
  const type = formData.get('type') as string
  if (!canEdit) {
    // For deposit edits, also accept manage_deposits permission (AI-1)
    if (type !== 'deposit' || !(await checkUserPermission('private_bookings', 'manage_deposits', user.id))) {
      return { error: 'Forbidden' }
    }
  }

  if (type === 'balance') {
    const parsed = editBalancePaymentSchema.safeParse({
      paymentId: formData.get('paymentId'),
      bookingId: formData.get('bookingId'),
      type: formData.get('type'),
      amount: formData.get('amount'),
      method: formData.get('method'),
      notes: formData.get('notes') ?? undefined,
    })
    if (!parsed.success) return { error: parsed.error.errors[0].message }

    const db = createAdminClient()
    const { data: oldPayment } = await db.from('private_booking_payments').select('amount, method').eq('id', parsed.data.paymentId).single()

    try {
      await updateBalancePayment(parsed.data.paymentId, parsed.data.bookingId, {
        amount: parseFloat(parsed.data.amount),
        method: parsed.data.method,
        notes: parsed.data.notes,
      })
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to update payment' }
    }

    await logAuditEvent({
      user_id: user.id,
      operation_type: 'update',
      operation_status: 'success',
      resource_type: 'private_booking_payment',
      additional_info: {
        action: 'edit_private_booking_payment',
        booking_id: parsed.data.bookingId,
        payment_id: parsed.data.paymentId,
        payment_type: 'balance',
        old_amount: oldPayment?.amount,
        new_amount: parseFloat(parsed.data.amount),
        old_method: oldPayment?.method,
        new_method: parsed.data.method,
      },
    })
    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${parsed.data.bookingId}`)
    return { success: true }
  }

  if (type === 'deposit') {
    const parsed = editDepositSchema.safeParse({
      bookingId: formData.get('bookingId'),
      type: formData.get('type'),
      amount: formData.get('amount'),
      method: formData.get('method'),
    })
    if (!parsed.success) return { error: parsed.error.errors[0].message }

    const db = createAdminClient()
    const { data: oldBooking } = await db.from('private_bookings').select('deposit_amount, deposit_payment_method, deposit_paid_date').eq('id', parsed.data.bookingId).single()
    const newAmount = parseFloat(parsed.data.amount)

    if (oldBooking?.deposit_paid_date && newAmount <= 0) {
      return { error: 'Paid deposit amount must be greater than £0' }
    }

    // SOP §12: reducing the deposit below the £250 default needs the General
    // Manager override permission, not just a recorded reason.
    if (newAmount < 250) {
      const canOverride = await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION, user.id)
      if (!canOverride) {
        return { error: 'Deposit reductions need General Manager override permission' }
      }
    }

    // SOP §12: reductions below £250 need a recorded reason; £0 needs an
    // explicit GM waiver. Collected from the deposit edit form.
    const reductionReason = (formData.get('reduction_reason') as string | null)?.trim() || undefined
    const waived = formData.get('waived') === 'true'
    const waivedReason = (formData.get('waived_reason') as string | null)?.trim() || undefined

    let confirmationBlockedReasons: string[] | undefined
    try {
      if (oldBooking?.deposit_paid_date) {
        // Paid deposit: update amount + method (existing behaviour)
        await updateDeposit(parsed.data.bookingId, {
          amount: newAmount,
          method: parsed.data.method,
        })
      } else {
        // Unpaid deposit: update amount only, clear PayPal order (CR-1, ID-1)
        const outcome = await updateDepositAmount(parsed.data.bookingId, newAmount, user.id, {
          reductionReason,
          waived,
          waivedReason,
        })
        confirmationBlockedReasons = outcome.confirmationBlockedReasons
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to update deposit' }
    }

    await logAuditEvent({
      user_id: user.id,
      operation_type: 'update',
      operation_status: 'success',
      resource_type: 'private_booking',
      additional_info: {
        action: 'edit_private_booking_deposit',
        booking_id: parsed.data.bookingId,
        old_amount: oldBooking?.deposit_amount,
        new_amount: newAmount,
        old_method: oldBooking?.deposit_payment_method,
        new_method: oldBooking?.deposit_paid_date ? parsed.data.method : oldBooking?.deposit_payment_method,
        deposit_paid: !!oldBooking?.deposit_paid_date,
        no_deposit_required: !oldBooking?.deposit_paid_date && newAmount <= 0,
        ...(reductionReason ? { reduction_reason: reductionReason } : {}),
        ...(waived ? { deposit_waived: true, waived_reason: waivedReason } : {}),
        ...(confirmationBlockedReasons ? { confirmation_blocked_reasons: confirmationBlockedReasons } : {}),
      },
    })
    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${parsed.data.bookingId}`)
    // A waived deposit used to confirm the booking whatever state it was in. It now confirms only
    // a booking that is ready, so staff are told when it stayed a draft and why (D24, BK-066).
    return confirmationBlockedReasons && confirmationBlockedReasons.length > 0
      ? {
          success: true,
          warning: `The deposit is waived, but the booking is still a draft. ${confirmationBlockedReasons.join(' ')}`,
        }
      : { success: true }
  }

  return { error: 'Invalid payment type' }
}

export async function deletePrivateBookingPayment(
  formData: FormData
): Promise<{ success?: boolean; error?: string }> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Unauthorized' }

  const canDelete = await checkUserPermission('private_bookings', 'manage', user.id)
  if (!canDelete) return { error: 'Forbidden' }

  const parsed = deletePaymentSchema.safeParse({
    paymentId: formData.get('paymentId'),
    type: formData.get('type'),
    bookingId: formData.get('bookingId'),
  })
  if (!parsed.success) return { error: parsed.error.errors[0].message }

  const { paymentId, type, bookingId } = parsed.data

  if (type === 'balance') {
    const db = createAdminClient()
    const { data: payment } = await db.from('private_booking_payments').select('amount, method').eq('id', paymentId).single()

    try {
      await deleteBalancePayment(paymentId, bookingId)
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to delete payment' }
    }

    await logAuditEvent({
      user_id: user.id,
      operation_type: 'delete',
      operation_status: 'success',
      resource_type: 'private_booking_payment',
      additional_info: { action: 'delete_private_booking_payment', booking_id: bookingId, payment_id: paymentId, payment_type: 'balance', amount: payment?.amount, method: payment?.method },
    })
  } else {
    const db = createAdminClient()
    const { data: booking } = await db.from('private_bookings').select('deposit_amount, deposit_payment_method, status').eq('id', bookingId).single()

    let statusReverted = false
    try {
      const result = await deleteDeposit(bookingId)
      statusReverted = result.statusReverted
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to delete deposit' }
    }

    await logAuditEvent({
      user_id: user.id,
      operation_type: 'delete',
      operation_status: 'success',
      resource_type: 'private_booking',
      additional_info: { action: 'delete_private_booking_deposit', booking_id: bookingId, amount: booking?.deposit_amount, method: booking?.deposit_payment_method, status_reverted: statusReverted },
    })
  }

  revalidatePath('/private-bookings')
  revalidatePath(`/private-bookings/${bookingId}`)
  return { success: true }
}

// ---------------------------------------------------------------------------
// Send manual SMS for a private booking (uses booking-specific queue)
// ---------------------------------------------------------------------------

export async function sendPrivateBookingSms(
  bookingId: string,
  message: string
): Promise<{ success?: boolean; error?: string }> {
  const [{ user }, canSend, canManage] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'send'),
    checkUserPermission('private_bookings', 'manage'),
  ])

  if (!canSend && !canManage) {
    return { error: 'You do not have permission to send SMS for private bookings' }
  }

  if (!user) {
    return { error: 'You must be signed in to send messages' }
  }

  const trimmedMessage = message?.trim()
  if (!trimmedMessage) {
    return { error: 'Message body is required' }
  }

  try {
    const admin = createAdminClient()
    const { data: booking, error: fetchError } = await admin
      .from('private_bookings')
      .select('id, contact_phone, customer_name, customer_first_name, customer_id, event_date')
      .eq('id', bookingId)
      .maybeSingle()

    if (fetchError || !booking) {
      return { error: 'Booking not found' }
    }

    if (!booking.contact_phone) {
      return { error: 'No phone number on file for this booking' }
    }

    const result = await SmsQueueService.queueAndSend({
      booking_id: bookingId,
      trigger_type: 'manual',
      template_key: 'private_booking_manual',
      message_body: trimmedMessage,
      customer_phone: booking.contact_phone,
      customer_name: booking.customer_name || booking.customer_first_name || undefined,
      customer_id: booking.customer_id,
      created_by: user.id,
      priority: 1,
      metadata: {
        template: 'private_booking_manual',
        sent_by: user.email ?? user.id,
      },
    })

    if (result?.error) {
      logger.error('Manual private booking SMS failed', {
        error: new Error(String(result.error)),
        metadata: { bookingId, userId: user.id },
      })
      return { error: typeof result.error === 'string' ? result.error : 'Failed to send SMS' }
    }

    revalidatePath(`/private-bookings/${bookingId}`)
    revalidatePath(`/private-bookings/${bookingId}/messages`)
    return { success: true }
  } catch (error) {
    logPrivateBookingActionError('Error sending private booking SMS:', error, { bookingId })
    return { error: getErrorMessage(error) }
  }
}

// ---------------------------------------------------------------------------
// Send a manual email for a private booking (P7, flag staff_message_email_option)
// ---------------------------------------------------------------------------

/**
 * The email sibling of sendPrivateBookingSms: same permission (private_bookings send or manage).
 * Goes to the booking's contact email, else the customer's, when usable; recorded on the booking
 * timeline and in the email log against the booking.
 */
export async function sendPrivateBookingEmail(
  bookingId: string,
  subject: string,
  message: string
): Promise<{ success?: boolean; error?: string }> {
  const [{ user }, canSend, canManage] = await Promise.all([
    getCurrentUser(),
    checkUserPermission('private_bookings', 'send'),
    checkUserPermission('private_bookings', 'manage'),
  ])

  if (!canSend && !canManage) {
    return { error: 'You do not have permission to send messages for private bookings' }
  }

  if (!user) {
    return { error: 'You must be signed in to send messages' }
  }

  if (!(await isStaffEmailOptionOn())) {
    return { error: 'Emailing guests from here is switched off' }
  }

  const trimmedSubject = subject?.trim()
  const trimmedMessage = message?.trim()
  if (!trimmedSubject) {
    return { error: 'Subject is required' }
  }
  if (!trimmedMessage) {
    return { error: 'Message body is required' }
  }

  try {
    const admin = createAdminClient()
    const { data: booking, error: fetchError } = await admin
      .from('private_bookings')
      .select('id, customer_id, contact_email')
      .eq('id', bookingId)
      .maybeSingle()

    if (fetchError || !booking) {
      return { error: 'Booking not found' }
    }

    const recipient = await resolvePrivateBookingEmailRecipient(booking, admin)
    if (!recipient.usable) {
      return { error: 'This booking has no usable email address' }
    }

    const result = await sendStaffOneOffEmail({
      to: recipient.email,
      subject: trimmedSubject,
      body: trimmedMessage,
      customerId: booking.customer_id ?? null,
      commType: 'private_booking_manual_email',
      privateBookingId: bookingId,
      withBookingSignature: true,
      metadata: { source: 'private_booking_messages_tab', sent_by: user.id },
    })

    if (!result.success) {
      logger.error('Manual private booking email failed', {
        error: new Error(result.error),
        metadata: { bookingId, userId: user.id },
      })
      return { error: result.error }
    }

    const { error: auditError } = await admin.from('private_booking_audit').insert({
      booking_id: bookingId,
      action: 'email_sent',
      field_name: 'email',
      new_value: 'private_booking_manual_email',
      metadata: {
        description: `Sent a manual email: "${trimmedSubject}"`,
        subject: trimmedSubject,
        recipient_source: recipient.source,
        email_message_id: result.emailMessageId,
      },
      performed_by: user.id,
    })
    if (auditError) {
      logger.error('Manual private booking email audit row not written', {
        error: new Error(auditError.message),
        metadata: { bookingId },
      })
    }

    revalidatePath(`/private-bookings/${bookingId}`)
    revalidatePath(`/private-bookings/${bookingId}/messages`)
    return { success: true }
  } catch (error) {
    logPrivateBookingActionError('Error sending private booking email:', error, { bookingId })
    return { error: getErrorMessage(error) }
  }
}

// Send the contract + terms to the customer (SOP §11: the contract must be
// provided before the deposit is paid, and the send must be recorded). The work
// is in sendPrivateBookingContractForSignature, which Confirm deposit also uses
// (owner decision D25, review BK-006).
export async function sendBookingContract(
  bookingId: string
): Promise<{ success?: boolean; version?: number; foodAgreementIncluded?: boolean; error?: string }> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Unauthorized' }

  const canSend = await checkUserPermission('private_bookings', 'generate_contracts')
    || await checkUserPermission('private_bookings', 'manage')
  if (!canSend) return { error: 'You do not have permission to send contracts' }

  try {
    const { sendPrivateBookingContractForSignature } = await import('@/services/private-bookings/contract-send')
    const sent = await sendPrivateBookingContractForSignature({
      bookingId,
      userId: user.id,
      userEmail: user.email ?? null,
      via: 'email_contract',
    })

    revalidatePath('/private-bookings')
    revalidatePath(`/private-bookings/${bookingId}`)
    return { success: true, version: sent.version, foodAgreementIncluded: sent.foodAgreementIncluded }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error sending booking contract:', error, { bookingId })
    return { error: getErrorMessage(error) }
  }
}

/**
 * Record that the staff event sheet has been issued for a booking (SOP §29).
 *
 * The event sheet route itself is read-only: opening the sheet is ordinary
 * navigation and must not change data. This action is the deliberate step, so
 * the status move and the audit entry only happen when a person asks for them.
 * Later states (sent_to_staff / locked) are managed elsewhere and never regress
 * here, hence the not_generated guard on the update.
 */
export async function markEventSheetGenerated(
  bookingId: string
): Promise<{ success?: boolean; error?: string }> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Not authenticated' }

  const canEdit = await checkUserPermission('private_bookings', 'edit')
  if (!canEdit) {
    return { error: 'You do not have permission to update private bookings' }
  }

  try {
    const admin = createAdminClient()

    const { error: statusError } = await admin
      .from('private_bookings')
      .update({ event_sheet_status: 'generated' })
      .eq('id', bookingId)
      .eq('event_sheet_status', 'not_generated')
    if (statusError) {
      throw new Error(statusError.message)
    }

    const { error: auditError } = await admin.from('private_booking_audit').insert({
      booking_id: bookingId,
      action: 'event_sheet_generated',
      performed_by: user.id,
    })
    if (auditError) {
      logger.error('Failed to audit event sheet generation', {
        error: new Error(auditError.message),
        metadata: { bookingId },
      })
    }

    revalidatePath(`/private-bookings/${bookingId}`)
    return { success: true }
  } catch (error: unknown) {
    logPrivateBookingActionError('Error marking event sheet as generated:', error, { bookingId })
    return { error: getErrorMessage(error) }
  }
}

/**
 * Close a private hire after the night (BK-062, BK-131; owner decision D27): record the balance as
 * settled at the till, what happened to the deposit, and mark the hire completed without sending
 * the guest anything. Keeping any of a deposit is a General Manager decision, as it is at
 * cancellation.
 */
export async function closeOutPrivateBooking(
  bookingId: string,
  input: {
    balanceSettledAtTill?: { method: 'cash' | 'card' } | null
    deposit?: import('@/services/private-bookings/close-out').DepositOutcome | null
  },
): Promise<{ success?: boolean; error?: string }> {
  const { user } = await getCurrentUser()
  if (!user) return { error: 'Not authenticated' }

  const [canManage, canManageDeposits] = await Promise.all([
    checkUserPermission('private_bookings', 'manage'),
    checkUserPermission('private_bookings', 'manage_deposits'),
  ])
  if (!canManage && !canManageDeposits) return { error: 'You do not have permission to close out private hires' }
  if (input.deposit?.outcome === 'kept' && !(await checkUserPermission('private_bookings', GM_OVERRIDE_ACTION))) {
    return { error: 'Keeping a deposit requires General Manager override permission' }
  }

  try {
    const { closeOutPrivateBooking: closeOut } = await import('@/services/private-bookings/close-out')
    const result = await closeOut({ bookingId, ...input, performedBy: user.id })
    await logAuditEvent({
      user_id: user.id,
      operation_type: 'update',
      resource_type: 'private_booking',
      resource_id: bookingId,
      operation_status: 'success',
      additional_info: {
        action: 'close_out',
        balance_recorded: result.balanceRecorded,
        deposit_status: result.depositStatus,
      },
    })
    revalidatePath(`/private-bookings/${bookingId}`)
    revalidatePath('/private-bookings')
    revalidateTag('dashboard', { expire: 0 })
    return { success: true }
  } catch (error: unknown) {
    logger.error('Error closing out a private hire', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { bookingId },
    })
    return { error: getErrorMessage(error) }
  }
}
