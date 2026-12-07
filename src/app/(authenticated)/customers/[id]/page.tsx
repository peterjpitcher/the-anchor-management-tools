'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams } from 'next/navigation'
import Link from 'next/link'
import { useSupabase } from '@/components/providers/SupabaseProvider'
import { usePermissions } from '@/contexts/PermissionContext'
import type { Customer } from '@/types/database'
import type { CustomerCommunication } from '@/types/communications'
import {
  toggleCustomerSmsOptIn,
  toggleCustomerWhatsAppOptIn,
  getCustomerConsentAudit,
  exportCustomerConsentAudit,
  getCustomerMessages,
  getCustomerSmsStats
} from '@/app/actions/customerSmsActions'
import { markMessagesAsRead } from '@/app/actions/messageActions'
import { sendCustomerEmail } from '@/app/actions/customerEmailActions'
import {
  clearCustomerEmailBlock,
  getCustomerEmailBlock,
  type CustomerEmailBlock,
} from '@/app/actions/emailSuppressionActions'
import { updateCustomer as updateCustomerAction, updateCustomerNotes } from '@/app/actions/customers'
import { UpdateBookingContactsModal } from '@/components/features/customers/UpdateBookingContactsModal'
import type { BookingContactOffer } from '@/services/private-bookings/contact-sync'
import { getCustomerLabelAssignments, getCustomerLabels, type CustomerLabel, type CustomerLabelAssignment } from '@/app/actions/customer-labels'
import { PageLayout, PageLoading, toast, Icon } from '@/ds'
import { Card, CardBody, CardHeader, FormFooter } from '@/ds'
import { Alert } from '@/ds'
import { Badge } from '@/ds'
import { Button } from '@/ds'
import { SearchInput } from '@/ds'
import { DataTable } from '@/ds'
import { Empty } from '@/ds'
import { Modal } from '@/ds'
import { Select } from '@/ds'
import { Section, Stat, StatGrid, SubHeading } from '@/ds'
import { Textarea } from '@/ds'
import { Input } from '@/ds'
import { MessageThread } from '@/components/features/messages/MessageThread'
import { CustomerForm } from '@/components/features/customers/CustomerForm'
import { CustomerLabelSelector } from '@/components/features/customers/CustomerLabelSelector'
import { MergeCustomerDialog } from '@/components/features/customers/MergeCustomerDialog'
import { getTableBookingStatusBadgeClasses } from '@/lib/table-bookings/ui'
import { privateBookingStatusTone } from '@/app/(authenticated)/private-bookings/_shared/status-ui'
import { CUSTOMERS_BACK_LABEL } from '../_shared/nav'
import {
  eventBookingReference,
  eventBookingSeatsCounted,
  eventBookingStatus,
  privateBookingCountsTowardValue,
  splitEventTableBookings,
} from '@/lib/customers/booking-history'
import { CONTACT_CHANNEL_TONE } from '../_shared/status-ui'

export const dynamic = 'force-dynamic'

/** Links the Edit Customer dialog's footer buttons to the form in its body. */
const EDIT_CUSTOMER_FORM_ID = 'edit-customer-form'

const CUSTOMER_DETAIL_SELECT = `
  id,
  first_name,
  last_name,
  email,
  mobile_number,
  created_at,
  sms_opt_in,
  sms_delivery_failures,
  last_sms_failure_reason,
  last_successful_sms_at,
  sms_deactivated_at,
  sms_deactivation_reason,
  whatsapp_opt_in,
  whatsapp_status,
  whatsapp_delivery_failures,
  last_whatsapp_failure_reason,
  last_successful_whatsapp_at,
  whatsapp_opt_in_at,
  whatsapp_opted_out_at,
  whatsapp_deactivated_at,
  whatsapp_deactivation_reason,
  last_whatsapp_inbound_at,
  internal_notes
`

type BookingSource = 'event' | 'table' | 'private' | 'parking'

type CustomerTableBooking = {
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
  /** Set when this table was booked as part of an event booking (BK-092). */
  event_booking_id: string | null
  table_names: string[]
}

type CustomerEventBooking = {
  id: string
  event_id: string | null
  status: string | null
  seats: number | null
  is_reminder_only: boolean | null
  created_at: string | null
  notes: string | null
  event: {
    id: string
    name: string
    date: string | null
    time: string | null
    event_status: string | null
    category: {
      id: string
      name: string
    } | null
  } | null
}

type CustomerPrivateBooking = {
  id: string
  event_date: string | null
  start_time: string | null
  status: string | null
  event_type: string | null
  guest_count: number | null
  // total_amount is the legacy NET total; calculated_total is NET, gross_total is
  // VAT-inclusive. Customer-facing values must prefer gross_total (stored prices are net).
  total_amount: number | null
  calculated_total: number | null
  gross_total: number | null
  deposit_amount: number | null
  source: string | null
  created_at: string | null
}

type CustomerParkingBooking = {
  id: string
  reference: string | null
  start_at: string | null
  end_at: string | null
  status: string | null
  payment_status: string | null
  vehicle_registration: string | null
  created_at: string | null
}

type CustomerCategoryPreference = {
  category_id: string
  category_name: string
  times_attended: number
  first_attended_date: string | null
  last_attended_date: string | null
}

type ConsentAuditRow = {
  id: string
  captured_at: string | null
  channel: string | null
  purpose: string | null
  status: string | null
  legal_basis: string | null
  source: string | null
  capture_method: string | null
  consent_text_version: string | null
}

type UnifiedCustomerBookingRow = {
  key: string
  id: string
  source: BookingSource
  source_label: string
  title: string
  reference: string | null
  status: string
  /** The stored status, for the badge colour (BK-092). */
  status_key: string
  /** Where the booking lives, so staff can open it from the profile (BK-181). */
  href: string | null
  interest: string
  party_size: number | null
  amount: number | null
  booking_datetime: string | null
  booking_timestamp: number
  booking_display: string
  summary: string
}

function toTitleCase(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function formatLabel(value: string | null | undefined, fallback = 'Unknown'): string {
  if (!value) return fallback
  return toTitleCase(value)
}

function toDateTimeIso(date: string | null | undefined, time: string | null | undefined): string | null {
  if (!date) return null
  if (time) {
    return `${date}T${time}`
  }
  return `${date}T00:00:00`
}

function toTimestamp(value: string | null | undefined): number {
  if (!value) return 0
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : 0
}

function formatLondonDateTime(value: string | null | undefined): string {
  if (!value) return 'Unknown time'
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
    return value
  }
}

function formatDateTimeWithFallback(
  isoValue: string | null | undefined,
  fallbackDate?: string | null,
  fallbackTime?: string | null
): string {
  if (isoValue) {
    return formatLondonDateTime(isoValue)
  }
  if (fallbackDate || fallbackTime) {
    return [fallbackDate || 'Unknown date', fallbackTime || 'Unknown time'].join(' ')
  }
  return 'Unknown time'
}

function formatCurrency(value: number): string {
  return new Intl.NumberFormat('en-GB', {
    style: 'currency',
    currency: 'GBP',
    maximumFractionDigits: 0
  }).format(value)
}

function formatDateForMetric(value: string | null | undefined): string {
  if (!value) return 'N/A'
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }).format(new Date(value))
  } catch {
    return value
  }
}

export default function CustomerViewPage() {
  const params = useParams<{ id: string }>()
  const customerId = params.id
  const supabase = useSupabase()
  const { hasPermission } = usePermissions()

  const canViewMessages = hasPermission('messages', 'view')
  const canManageCustomers = hasPermission('customers', 'manage')
  // Merging folds this record into another and anonymises it, so it needs customers delete:
  // managers and super admins (BK-164).
  const canMergeCustomers = hasPermission('customers', 'delete')
  const canManageContactPreferences = hasPermission('customers', 'manage_contact_preferences')
  const canManageWhatsAppOptIn = hasPermission('customers', 'manage_whatsapp_opt_in')
  const canViewConsentAudit = hasPermission('messages', 'view_consent_audit')
  const canExportConsentAudit = hasPermission('messages', 'export_consent_audit')
  const canEmailCustomer = hasPermission('messages', 'send_transactional') || hasPermission('messages', 'manage')
  const canViewContactPreferences = hasPermission('customers', 'view_contact_preferences')

  const [customer, setCustomer] = useState<Customer | null>(null)
  // BK-163: upcoming private hires still carrying the phone or email just changed on the customer.
  const [bookingsWithOldContact, setBookingsWithOldContact] = useState<BookingContactOffer[]>([])
  const [loading, setLoading] = useState(true)
  const [togglingSmsSetting, setTogglingSmsSetting] = useState(false)
  const [togglingWhatsAppSetting, setTogglingWhatsAppSetting] = useState(false)
  const [messages, setMessages] = useState<CustomerCommunication[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [tableBookings, setTableBookings] = useState<CustomerTableBooking[]>([])
  const [eventBookings, setEventBookings] = useState<CustomerEventBooking[]>([])
  const [privateBookings, setPrivateBookings] = useState<CustomerPrivateBooking[]>([])
  const [parkingBookings, setParkingBookings] = useState<CustomerParkingBooking[]>([])
  // Booking types whose query failed: shown as an error, never as 'no bookings' (BK-092).
  const [bookingLoadErrors, setBookingLoadErrors] = useState<string[]>([])
  const [categoryPreferences, setCategoryPreferences] = useState<CustomerCategoryPreference[]>([])
  const [consentAudit, setConsentAudit] = useState<ConsentAuditRow[]>([])
  const [smsStats, setSmsStats] = useState<{
    customer: {
      sms_opt_in: boolean
      sms_delivery_failures: number
      last_sms_failure_reason: string | null
      last_successful_sms_at: string | null
      sms_deactivated_at: string | null
      sms_deactivation_reason: string | null
    }
    stats: {
      totalMessages: number
      deliveredMessages: number
      failedMessages: number
      deliveryRate: string
    }
  } | null>(null)

  const [availableLabels, setAvailableLabels] = useState<CustomerLabel[]>([])
  const [customerLabelAssignments, setCustomerLabelAssignments] = useState<CustomerLabelAssignment[]>([])
  const [isEditingCustomer, setIsEditingCustomer] = useState(false)
  const [isMergingCustomer, setIsMergingCustomer] = useState(false)
  const [savingCustomer, setSavingCustomer] = useState(false)
  const [isEmailingCustomer, setIsEmailingCustomer] = useState(false)
  const [emailSubject, setEmailSubject] = useState('')
  const [emailBody, setEmailBody] = useState('')
  const [sendingEmail, setSendingEmail] = useState(false)
  // The modal used to show nothing but the address. Staff could not see that the guest had
  // unsubscribed, that the address had bounced, or that it was suppressed and the send was
  // going to be refused before it left the building.
  const [emailBlock, setEmailBlock] = useState<CustomerEmailBlock | null>(null)
  const [emailBlockLoading, setEmailBlockLoading] = useState(false)
  const [clearingEmailBlock, setClearingEmailBlock] = useState(false)
  const [notesValue, setNotesValue] = useState('')
  const [isEditingNotes, setIsEditingNotes] = useState(false)
  const [isSavingNotes, setIsSavingNotes] = useState(false)
  const [bookingSearch, setBookingSearch] = useState('')
  const [bookingTypeFilter, setBookingTypeFilter] = useState<BookingSource | 'all'>('all')
  const [bookingStatusFilter, setBookingStatusFilter] = useState('all')
  const [bookingInterestFilter, setBookingInterestFilter] = useState('all')
  const [bookingTimeFilter, setBookingTimeFilter] = useState<'all' | 'upcoming' | 'past'>('all')

  const loadMessages = useCallback(async () => {
    if (!customerId) return

    setMessagesLoading(true)
    try {
      const messagesResult = await getCustomerMessages(customerId)
      if ('error' in messagesResult) {
        console.error('Failed to load messages:', messagesResult.error)
        toast.error('Failed to load messages')
        return
      }

      setMessages(messagesResult.messages)

      if (canViewMessages) {
        const hasUnreadInbound = messagesResult.messages.some(
          (message: CustomerCommunication) => message.direction === 'inbound' && (
            (message.channel === 'email' && !message.staff_read_at) ||
            ((message.channel === 'sms' || message.channel === 'whatsapp') && !message.read_at)
          )
        )
        if (hasUnreadInbound) {
          await markMessagesAsRead(customerId)
        }
      }
    } catch (error) {
      console.error('Error loading messages:', error)
      toast.error('Failed to load messages')
    } finally {
      setMessagesLoading(false)
    }
  }, [canViewMessages, customerId])

  const loadData = useCallback(async () => {
    if (!customerId) return

    setLoading(true)
    try {
      const [
        { data: customerData, error: customerError },
        { data: customerTableBookings, error: tableBookingsError },
        { data: customerEventBookings, error: eventBookingsError },
        { data: customerPrivateBookings, error: privateBookingsError },
        { data: customerParkingBookings, error: parkingBookingsError },
        { data: customerCategoryStats, error: categoryStatsError },
        smsStatsResult,
        customerLabelsResult,
        customerAssignmentsResult,
        consentAuditResult,
      ] = await Promise.all([
        (supabase as any)
          .from('customers')
          .select(CUSTOMER_DETAIL_SELECT)
          .eq('id', customerId)
          .single(),
        supabase.from('table_bookings')
          .select(
            'id, booking_reference, booking_date, booking_time, start_datetime, party_size, booking_type, booking_purpose, status, source, created_at, high_chair_count, is_outside_seating, event_booking_id, assignments:booking_table_assignments(table:tables!booking_table_assignments_table_id_fkey(name, table_number))'
          )
          .eq('customer_id', customerId)
          .order('start_datetime', { ascending: false, nullsFirst: false })
          .order('booking_date', { ascending: false })
          .order('booking_time', { ascending: false }),
        supabase.from('bookings')
          .select(`
            id,
            event_id,
            status,
            seats,
            is_reminder_only,
            created_at,
            notes,
            event:events(
              id,
              name,
              date,
              time,
              event_status,
              category:event_categories(
                id,
                name
              )
            )
          `)
          .eq('customer_id', customerId)
          .order('created_at', { ascending: false }),
        supabase.from('private_bookings')
          .select(
            'id, event_date, start_time, status, event_type, guest_count, total_amount, deposit_amount, source, created_at'
          )
          .eq('customer_id', customerId)
          .order('event_date', { ascending: false })
          .order('start_time', { ascending: false }),
        supabase.from('parking_bookings')
          .select(
            'id, reference, start_at, end_at, status, payment_status, vehicle_registration, created_at'
          )
          .eq('customer_id', customerId)
          .order('start_at', { ascending: false }),
        supabase.from('customer_category_stats')
          .select(`
            category_id,
            times_attended,
            first_attended_date,
            last_attended_date,
            event_category:event_categories(
              id,
              name
            )
          `)
          .eq('customer_id', customerId)
          .order('times_attended', { ascending: false }),
        getCustomerSmsStats(customerId),
        getCustomerLabels(),
        getCustomerLabelAssignments(customerId),
        canViewConsentAudit ? getCustomerConsentAudit(customerId) : Promise.resolve({ data: [] }),
      ])

      if (customerError) {
        throw customerError
      }
      if (!customerData) {
        throw new Error('Customer not found')
      }
      const typedCustomer = customerData as Customer
      setCustomer(typedCustomer)
      setNotesValue(typedCustomer.internal_notes ?? '')

      const loadErrors: string[] = []
      if (tableBookingsError) {
        console.error('Failed to load customer table bookings:', tableBookingsError)
        loadErrors.push('table bookings')
        setTableBookings([])
      } else {
        const rows = Array.isArray(customerTableBookings) ? customerTableBookings : []
        setTableBookings(
          rows.map((row: any) => ({
            id: row.id,
            booking_reference: row.booking_reference || null,
            booking_date: row.booking_date || null,
            booking_time: row.booking_time || null,
            start_datetime: row.start_datetime || null,
            party_size: row.party_size ?? null,
            booking_type: row.booking_type || null,
            booking_purpose: row.booking_purpose || null,
            status: row.status || null,
            source: row.source || null,
            created_at: row.created_at || null,
            high_chair_count: row.high_chair_count ?? null,
            is_outside_seating: row.is_outside_seating ?? null,
            event_booking_id: row.event_booking_id || null,
            table_names: (Array.isArray(row.assignments) ? row.assignments : [])
              .map((assignment: any) => {
                const table = Array.isArray(assignment?.table) ? assignment.table[0] : assignment?.table
                return table?.name || (table?.table_number ? `Table ${table.table_number}` : null)
              })
              .filter((name: string | null): name is string => Boolean(name))
          }))
        )
      }

      if (eventBookingsError) {
        console.error('Failed to load customer event bookings:', eventBookingsError)
        loadErrors.push('event bookings')
        setEventBookings([])
      } else {
        const rows = Array.isArray(customerEventBookings) ? customerEventBookings : []
        setEventBookings(
          rows.map((row: any) => {
            const rawEvent = Array.isArray(row.event) ? row.event[0] : row.event
            const rawCategory = rawEvent?.category
            const category = Array.isArray(rawCategory) ? rawCategory[0] : rawCategory
            return {
              id: row.id,
              event_id: row.event_id || null,
              status: row.status || null,
              seats: row.seats ?? null,
              is_reminder_only: row.is_reminder_only ?? null,
              created_at: row.created_at || null,
              notes: row.notes || null,
              event: rawEvent
                ? {
                    id: rawEvent.id,
                    name: rawEvent.name,
                    date: rawEvent.date || null,
                    time: rawEvent.time || null,
                    event_status: rawEvent.event_status || null,
                    category: category
                      ? {
                          id: category.id,
                          name: category.name
                        }
                      : null
                  }
                : null
            }
          })
        )
      }

      if (privateBookingsError) {
        console.error('Failed to load customer private bookings:', privateBookingsError)
        loadErrors.push('private bookings')
        setPrivateBookings([])
      } else {
        const rows = Array.isArray(customerPrivateBookings) ? customerPrivateBookings : []
        // Stored private-booking prices are NET. The VAT-inclusive gross_total /
        // calculated_total live on the private_bookings_with_details view (not the
        // base table, which lacks `source`), so fetch them separately and merge by id
        // to keep customer-facing values VAT-inclusive without dropping `source`.
        const grossById = new Map<string, { gross: number | null; calc: number | null }>()
        if (rows.length > 0) {
          const { data: grossRows } = await supabase
            .from('private_bookings_with_details')
            .select('id, gross_total, calculated_total')
            .in('id', rows.map((r: any) => r.id))
          for (const g of (grossRows ?? []) as any[]) {
            grossById.set(g.id, { gross: g.gross_total ?? null, calc: g.calculated_total ?? null })
          }
        }
        setPrivateBookings(
          rows.map((row: any) => ({
            id: row.id,
            event_date: row.event_date || null,
            start_time: row.start_time || null,
            status: row.status || null,
            event_type: row.event_type || null,
            guest_count: row.guest_count ?? null,
            total_amount: row.total_amount ?? null,
            calculated_total: grossById.get(row.id)?.calc ?? null,
            gross_total: grossById.get(row.id)?.gross ?? null,
            deposit_amount: row.deposit_amount ?? null,
            source: row.source || null,
            created_at: row.created_at || null
          }))
        )
      }

      if (parkingBookingsError) {
        console.error('Failed to load customer parking bookings:', parkingBookingsError)
        loadErrors.push('parking bookings')
        setParkingBookings([])
      } else {
        const rows = Array.isArray(customerParkingBookings) ? customerParkingBookings : []
        setParkingBookings(
          rows.map((row: any) => ({
            id: row.id,
            reference: row.reference || null,
            start_at: row.start_at || null,
            end_at: row.end_at || null,
            status: row.status || null,
            payment_status: row.payment_status || null,
            vehicle_registration: row.vehicle_registration || null,
            created_at: row.created_at || null
          }))
        )
      }

      setBookingLoadErrors(loadErrors)

      if (categoryStatsError) {
        console.error('Failed to load customer category preferences:', categoryStatsError)
        setCategoryPreferences([])
      } else {
        const rows = Array.isArray(customerCategoryStats) ? customerCategoryStats : []
        setCategoryPreferences(
          rows.map((row: any) => {
            const rawCategory = row.event_category
            const category = Array.isArray(rawCategory) ? rawCategory[0] : rawCategory
            return {
              category_id: row.category_id,
              category_name: category?.name || 'Uncategorised',
              times_attended: row.times_attended ?? 0,
              first_attended_date: row.first_attended_date || null,
              last_attended_date: row.last_attended_date || null
            }
          })
        )
      }

      if ('error' in smsStatsResult) {
        console.error('Failed to load SMS stats:', smsStatsResult.error)
      } else {
        setSmsStats(smsStatsResult)
      }

      if (customerLabelsResult.data) {
        setAvailableLabels(customerLabelsResult.data)
      } else if (customerLabelsResult.error) {
        console.error('Failed to load customer labels:', customerLabelsResult.error)
        setAvailableLabels([])
      }

      if (customerAssignmentsResult.data) {
        setCustomerLabelAssignments(customerAssignmentsResult.data)
      } else if (customerAssignmentsResult.error) {
        console.error('Failed to load customer label assignments:', customerAssignmentsResult.error)
        setCustomerLabelAssignments([])
      }

      if ('error' in consentAuditResult) {
        console.error('Failed to load customer consent audit:', consentAuditResult.error)
        setConsentAudit([])
      } else {
        setConsentAudit((consentAuditResult.data || []) as ConsentAuditRow[])
      }

      await loadMessages()
    } catch (error) {
      console.error('Error loading customer details:', error)
      toast.error('Failed to load customer details.')
    } finally {
      setLoading(false)
    }
  }, [canViewConsentAudit, customerId, loadMessages, supabase])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const handleToggleSms = async () => {
    if (!customer) return

    setTogglingSmsSetting(true)
    const newOptIn = customer.sms_opt_in === false
    const result = await toggleCustomerSmsOptIn(customer.id, newOptIn)

    if ('error' in result) {
      toast.error(`Failed to update SMS settings: ${result.error}`)
      setTogglingSmsSetting(false)
      return
    }

    toast.success(`SMS ${newOptIn ? 'activated' : 'deactivated'} for customer`)
    setCustomer({ ...customer, sms_opt_in: newOptIn })

    const stats = await getCustomerSmsStats(customer.id)
    if (!('error' in stats)) {
      setSmsStats(stats)
    }

    setTogglingSmsSetting(false)
  }

  const handleToggleWhatsApp = async () => {
    if (!customer) return

    setTogglingWhatsAppSetting(true)
    const newOptIn = customer.whatsapp_opt_in !== true
    const result = await toggleCustomerWhatsAppOptIn(customer.id, newOptIn)

    if ('error' in result) {
      toast.error(`Failed to update WhatsApp settings: ${result.error}`)
      setTogglingWhatsAppSetting(false)
      return
    }

    toast.success(`WhatsApp ${newOptIn ? 'activated' : 'deactivated'} for customer`)
    setCustomer({
      ...customer,
      whatsapp_opt_in: newOptIn,
      whatsapp_status: newOptIn ? 'active' : 'opted_out',
      whatsapp_delivery_failures: newOptIn ? 0 : customer.whatsapp_delivery_failures,
    })
    setTogglingWhatsAppSetting(false)
  }

  const handleUpdateCustomer = async (data: Omit<Customer, 'id' | 'created_at'>) => {
    if (!customer) return

    setSavingCustomer(true)
    try {
      const formData = new FormData()
      formData.append('first_name', data.first_name)
      if (data.last_name) formData.append('last_name', data.last_name)
      // Always sent, even when blank. Omitting a cleared email made the server
      // treat it as "not edited" and keep the old address.
      formData.append('email', data.email ?? '')
      if (data.mobile_number) formData.append('mobile_number', data.mobile_number)
      formData.append('default_country_code', '44')

      const result = await updateCustomerAction(customer.id, formData)

      if (result.error) {
        toast.error(result.error)
        return
      }

      toast.success('Customer updated successfully')
      setIsEditingCustomer(false)
      setBookingsWithOldContact(result.privateBookingsWithOldContact ?? [])
      await loadData()
    } catch (error) {
      console.error('Error updating customer:', error)
      toast.error('Failed to update customer')
    } finally {
      setSavingCustomer(false)
    }
  }

  /**
   * Load the email state behind the compose box.
   *
   * `email_suppressions` is service-role only, so this has to come from a server action
   * rather than the page's own query. A failure leaves `emailBlock` null and the modal simply
   * shows no consent panel: staff can still send, which is the right trade for a service
   * message they are writing by hand.
   */
  const loadEmailBlock = useCallback(async (id: string) => {
    setEmailBlockLoading(true)
    try {
      const result = await getCustomerEmailBlock(id)
      setEmailBlock(result.block ?? null)
    } catch (error) {
      console.error('Error loading customer email state:', error)
      setEmailBlock(null)
    } finally {
      setEmailBlockLoading(false)
    }
  }, [])

  // The Contact Preferences card shows the email state too, so it loads with the page and not
  // only when the compose box opens.
  const customerEmail = customer?.email ?? null
  const loadedCustomerId = customer?.id ?? null
  useEffect(() => {
    if (!loadedCustomerId || !customerEmail || !canViewContactPreferences) return
    void loadEmailBlock(loadedCustomerId)
  }, [canViewContactPreferences, customerEmail, loadEmailBlock, loadedCustomerId])

  const openCustomerEmail = () => {
    if (!customer) return
    setIsEmailingCustomer(true)
    void loadEmailBlock(customer.id)
  }

  const handleClearEmailBlock = async () => {
    if (!customer) return

    setClearingEmailBlock(true)
    try {
      const result = await clearCustomerEmailBlock(customer.id)
      if (result.error) {
        toast.error(result.error)
        return
      }
      toast.success('Email to this address is unblocked')
      await loadEmailBlock(customer.id)
    } catch (error) {
      console.error('Error clearing customer email block:', error)
      toast.error('Failed to clear the block')
    } finally {
      setClearingEmailBlock(false)
    }
  }

  const handleSendCustomerEmail = async () => {
    if (!customer) return
    if (!emailSubject.trim() || !emailBody.trim()) return

    setSendingEmail(true)
    try {
      const result = await sendCustomerEmail(customer.id, emailSubject, emailBody)

      if (result.error) {
        toast.error(result.error)
        return
      }

      toast.success('Email sent')
      setIsEmailingCustomer(false)
      setEmailSubject('')
      setEmailBody('')
    } catch (error) {
      console.error('Error sending customer email:', error)
      toast.error('Failed to send email')
    } finally {
      setSendingEmail(false)
    }
  }

  const handleExportConsentAudit = async () => {
    if (!customer) return
    const result = await exportCustomerConsentAudit(customer.id)
    if ('error' in result) {
      toast.error(result.error || 'Failed to export customer consent audit')
      return
    }

    const blob = new Blob([result.data], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = result.fileName
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  }

  const handleSaveNotes = async () => {
    if (!customer) return
    setIsSavingNotes(true)
    try {
      const result = await updateCustomerNotes(customer.id, notesValue)
      if (result.error) {
        toast.error(result.error)
        return
      }
      setCustomer({ ...customer, internal_notes: notesValue.trim() || null })
      setIsEditingNotes(false)
      toast.success('Notes saved')
    } catch {
      toast.error('Failed to save notes')
    } finally {
      setIsSavingNotes(false)
    }
  }

  const unifiedBookings = useMemo<UnifiedCustomerBookingRow[]>(() => {
    const rows: UnifiedCustomerBookingRow[] = []
    // A table booked as part of an event booking is shown on the event's row, not again (BK-092).
    const { standalone: standaloneTableBookings, byEventBooking: tablesByEventBooking } = splitEventTableBookings(
      tableBookings,
      new Set(eventBookings.map((booking) => booking.id))
    )

    standaloneTableBookings.forEach((booking) => {
      const bookingDateTime = booking.start_datetime || toDateTimeIso(booking.booking_date, booking.booking_time)
      const bookingTimestamp = toTimestamp(bookingDateTime || booking.created_at)
      rows.push({
        key: `table-${booking.id}`,
        id: booking.id,
        source: 'table',
        source_label: 'Table',
        title: formatLabel(booking.booking_type, 'Table Booking'),
        reference: booking.booking_reference || booking.id.slice(0, 8).toUpperCase(),
        status: formatLabel(booking.status, 'Unknown'),
        status_key: (booking.status || 'unknown').toLowerCase(),
        href: `/table-bookings/${booking.id}`,
        interest: formatLabel(booking.booking_purpose || booking.booking_type, 'Dining'),
        party_size: booking.party_size ?? null,
        amount: null,
        booking_datetime: bookingDateTime,
        booking_timestamp: bookingTimestamp,
        booking_display: formatDateTimeWithFallback(bookingDateTime, booking.booking_date, booking.booking_time),
        summary: [
          formatLabel(booking.booking_purpose, 'No purpose set'),
          formatLabel(booking.source, 'Internal'),
          ...(booking.is_outside_seating ? ['Outside'] : []),
          ...((booking.high_chair_count ?? 0) > 0 ? [`High chair ×${booking.high_chair_count}`] : [])
        ].join(' · ')
      })
    })

    eventBookings.forEach((booking) => {
      const bookingDateTime = toDateTimeIso(booking.event?.date, booking.event?.time)
      const bookingTimestamp = toTimestamp(bookingDateTime || booking.created_at)
      const reminderOnly = booking.is_reminder_only || (booking.seats ?? 0) <= 0
      // The booking's own status and reference, not 'Booked' and the event's id (BK-092).
      const eventStatus = eventBookingStatus(booking.status, Boolean(reminderOnly))
      const tableNames = (tablesByEventBooking.get(booking.id) ?? []).flatMap((table) => table.table_names)
      rows.push({
        key: `event-${booking.id}`,
        id: booking.id,
        source: 'event',
        source_label: 'Event',
        title: booking.event?.name || 'Event Booking',
        reference: eventBookingReference(booking.id),
        status: eventStatus.label,
        status_key: eventStatus.key,
        href: booking.event_id ? `/events/${booking.event_id}` : null,
        interest: booking.event?.category?.name || 'Live Event',
        party_size: booking.seats ?? null,
        amount: null,
        booking_datetime: bookingDateTime,
        booking_timestamp: bookingTimestamp,
        booking_display: formatDateTimeWithFallback(bookingDateTime, booking.event?.date, booking.event?.time),
        summary: [
          `${booking.seats ?? 0} seat${(booking.seats ?? 0) === 1 ? '' : 's'}`,
          tableNames.length > 0 ? `Table: ${Array.from(new Set(tableNames)).join(', ')}` : null,
          booking.event?.event_status ? `Event ${formatLabel(booking.event.event_status)}` : null
        ]
          .filter(Boolean)
          .join(' · ')
      })
    })

    privateBookings.forEach((booking) => {
      const bookingDateTime = toDateTimeIso(booking.event_date, booking.start_time)
      const bookingTimestamp = toTimestamp(bookingDateTime || booking.created_at)
      rows.push({
        key: `private-${booking.id}`,
        id: booking.id,
        source: 'private',
        source_label: 'Private',
        title: formatLabel(booking.event_type, 'Private Booking'),
        reference: booking.id.slice(0, 8).toUpperCase(),
        status: formatLabel(booking.status, 'Unknown'),
        status_key: (booking.status || 'unknown').toLowerCase(),
        href: `/private-bookings/${booking.id}`,
        interest: formatLabel(booking.event_type, 'Private Event'),
        party_size: booking.guest_count ?? null,
        amount: booking.gross_total ?? booking.calculated_total ?? booking.total_amount ?? null,
        booking_datetime: bookingDateTime,
        booking_timestamp: bookingTimestamp,
        booking_display: formatDateTimeWithFallback(bookingDateTime, booking.event_date, booking.start_time),
        summary: [
          `${booking.guest_count ?? 0} guest${(booking.guest_count ?? 0) === 1 ? '' : 's'}`,
          booking.source ? `Source ${formatLabel(booking.source)}` : null
        ]
          .filter(Boolean)
          .join(' · ')
      })
    })

    parkingBookings.forEach((booking) => {
      const bookingTimestamp = toTimestamp(booking.start_at || booking.created_at)
      rows.push({
        key: `parking-${booking.id}`,
        id: booking.id,
        source: 'parking',
        source_label: 'Parking',
        title: booking.vehicle_registration ? `Parking ${booking.vehicle_registration}` : 'Parking Booking',
        reference: booking.reference || booking.id.slice(0, 8).toUpperCase(),
        status: booking.payment_status
          ? `${formatLabel(booking.status, 'Unknown')} / ${formatLabel(booking.payment_status)}`
          : formatLabel(booking.status, 'Unknown'),
        status_key: (booking.status || 'unknown').toLowerCase(),
        href: null,
        interest: 'Parking',
        party_size: null,
        amount: null,
        booking_datetime: booking.start_at,
        booking_timestamp: bookingTimestamp,
        booking_display: formatDateTimeWithFallback(booking.start_at),
        summary: booking.end_at ? `Ends ${formatLondonDateTime(booking.end_at)}` : 'No end time'
      })
    })

    return rows.sort((a, b) => b.booking_timestamp - a.booking_timestamp)
  }, [eventBookings, parkingBookings, privateBookings, tableBookings])

  const bookingStatusOptions = useMemo(
    () => Array.from(new Set(unifiedBookings.map((booking) => booking.status))).sort((a, b) => a.localeCompare(b)),
    [unifiedBookings]
  )

  const bookingInterestOptions = useMemo(
    () => Array.from(new Set(unifiedBookings.map((booking) => booking.interest))).sort((a, b) => a.localeCompare(b)),
    [unifiedBookings]
  )

  const filteredBookings = useMemo(() => {
    const now = Date.now()
    const searchValue = bookingSearch.trim().toLowerCase()

    return unifiedBookings.filter((booking) => {
      if (bookingTypeFilter !== 'all' && booking.source !== bookingTypeFilter) {
        return false
      }

      if (bookingStatusFilter !== 'all' && booking.status !== bookingStatusFilter) {
        return false
      }

      if (bookingInterestFilter !== 'all' && booking.interest !== bookingInterestFilter) {
        return false
      }

      if (bookingTimeFilter === 'upcoming') {
        if (!booking.booking_timestamp || booking.booking_timestamp < now) return false
      }

      if (bookingTimeFilter === 'past') {
        if (!booking.booking_timestamp || booking.booking_timestamp >= now) return false
      }

      if (!searchValue) return true

      const searchableText = [
        booking.title,
        booking.reference,
        booking.status,
        booking.interest,
        booking.summary
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()

      return searchableText.includes(searchValue)
    })
  }, [
    bookingInterestFilter,
    bookingSearch,
    bookingStatusFilter,
    bookingTimeFilter,
    bookingTypeFilter,
    unifiedBookings
  ])

  const bookingInsights = useMemo(() => {
    const sourceCounts: Record<BookingSource, number> = {
      event: 0,
      table: 0,
      private: 0,
      parking: 0
    }

    const statusCounts = new Map<string, number>()
    const interestCounts = new Map<string, number>()
    const datedBookings = unifiedBookings.filter((booking) => booking.booking_timestamp > 0)

    for (const booking of unifiedBookings) {
      sourceCounts[booking.source] += 1
      statusCounts.set(booking.status, (statusCounts.get(booking.status) || 0) + 1)
      interestCounts.set(booking.interest, (interestCounts.get(booking.interest) || 0) + 1)
    }

    const partySizes = unifiedBookings
      .map((booking) => booking.party_size)
      .filter((value): value is number => typeof value === 'number' && value > 0)
    const averagePartySize = partySizes.length > 0
      ? partySizes.reduce((sum, value) => sum + value, 0) / partySizes.length
      : null

    // Cancelled and expired bookings are not seats taken; they count as disrupted below (BK-092).
    const totalEventSeats = eventBookings.reduce((sum, booking) => sum + eventBookingSeatsCounted(booking), 0)

    const reminderOnlyEvents = eventBookings.filter((booking) => booking.is_reminder_only || (booking.seats ?? 0) <= 0).length
    // A cancelled hire is not part of the customer's lifetime value (BK-092).
    const totalPrivateValue = privateBookings
      .filter((booking) => privateBookingCountsTowardValue(booking.status))
      .reduce((sum, booking) => sum + ((booking.gross_total ?? booking.calculated_total ?? booking.total_amount) ?? 0), 0)

    const topTablePurposeMap = new Map<string, number>()
    tableBookings.forEach((booking) => {
      const key = formatLabel(booking.booking_purpose || booking.booking_type, 'Dining')
      topTablePurposeMap.set(key, (topTablePurposeMap.get(key) || 0) + 1)
    })
    const topTablePurpose = Array.from(topTablePurposeMap.entries()).sort((a, b) => b[1] - a[1])[0] || null

    const topInterest = Array.from(interestCounts.entries()).sort((a, b) => b[1] - a[1])[0] || null
    const statusMix = Array.from(statusCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6)

    const bookingDayMap = new Map<string, number>()
    datedBookings.forEach((booking) => {
      const day = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London',
        weekday: 'long'
      }).format(new Date(booking.booking_timestamp))
      bookingDayMap.set(day, (bookingDayMap.get(day) || 0) + 1)
    })
    const preferredDay = Array.from(bookingDayMap.entries()).sort((a, b) => b[1] - a[1])[0] || null

    const now = Date.now()
    const upcomingCount = datedBookings.filter((booking) => booking.booking_timestamp >= now).length
    const firstBooking = datedBookings.length > 0 ? datedBookings.reduce((min, booking) =>
      booking.booking_timestamp < min.booking_timestamp ? booking : min
    ) : null
    const latestBooking = datedBookings.length > 0 ? datedBookings.reduce((max, booking) =>
      booking.booking_timestamp > max.booking_timestamp ? booking : max
    ) : null

    const disruptedBookings = unifiedBookings.filter((booking) =>
      /(cancel|no show|expired|failed|rejected)/i.test(booking.status)
    ).length

    return {
      sourceCounts,
      totalBookings: unifiedBookings.length,
      upcomingCount,
      firstBooking,
      latestBooking,
      averagePartySize,
      totalEventSeats,
      reminderOnlyEvents,
      totalPrivateValue,
      topCategory: categoryPreferences[0] || null,
      topTablePurpose,
      topInterest,
      preferredDay,
      disruptedBookings,
      statusMix
    }
  }, [categoryPreferences, eventBookings, privateBookings, tableBookings, unifiedBookings])

  const topCategoryPreferences = useMemo(() => categoryPreferences.slice(0, 6), [categoryPreferences])

  const maxCategoryAttendance = useMemo(
    () => Math.max(...topCategoryPreferences.map((pref) => pref.times_attended), 1),
    [topCategoryPreferences]
  )

  const bookingColumns = useMemo(() => [
    {
      key: 'booking_display',
      header: 'When',
      sortable: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => a.booking_timestamp - b.booking_timestamp,
      cell: (booking: UnifiedCustomerBookingRow) => (
        <div className="space-y-1">
          <p className="text-sm font-medium text-text">{booking.booking_display}</p>
          <p className="text-xs text-text-muted">{booking.reference ? `Ref ${booking.reference}` : 'No reference'}</p>
        </div>
      )
    },
    {
      key: 'source_label',
      header: 'Type',
      sortable: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => a.source_label.localeCompare(b.source_label),
      cell: (booking: UnifiedCustomerBookingRow) => (
        <Badge size="sm">{booking.source_label}</Badge>
      )
    },
    {
      key: 'title',
      header: 'Booking',
      sortable: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => a.title.localeCompare(b.title),
      cell: (booking: UnifiedCustomerBookingRow) => (
        <div className="space-y-1">
          {booking.href ? (
            // Opens the booking itself (BK-181); the event row opens its event page.
            <Link href={booking.href} className="text-sm font-medium text-primary hover:underline">
              {booking.title}
            </Link>
          ) : (
            <p className="text-sm font-medium text-text">{booking.title}</p>
          )}
          <p className="text-xs text-text-muted">{booking.summary}</p>
        </div>
      )
    },
    {
      key: 'status',
      header: 'Status',
      sortable: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => a.status.localeCompare(b.status),
      cell: (booking: UnifiedCustomerBookingRow) => {
        // Status colours come from the booking status maps, so a status reads the same here as
        // on the screens that own it: private bookings use the private booking map (the bookings
        // list and calendar), everything else the table booking map (owner decision D4: FOH, BOH
        // and the booking page). Each row carries its stored status key, so the colour never
        // depends on the label (an event booking labelled "Booked" is 'confirmed', BK-092).
        const statusKey = booking.status_key

        if (booking.source === 'private') {
          return (
            <Badge size="sm" tone={privateBookingStatusTone(statusKey)}>
              {booking.status}
            </Badge>
          )
        }

        // The table booking map returns Badge-matching class strings (it includes category
        // tones Badge has no prop for), so they are applied over Badge's neutral colours.
        return (
          <Badge size="sm" className={getTableBookingStatusBadgeClasses(statusKey)}>
            {booking.status}
          </Badge>
        )
      }
    },
    {
      key: 'interest',
      header: 'Interest',
      sortable: true,
      hideOnMobile: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => a.interest.localeCompare(b.interest),
      cell: (booking: UnifiedCustomerBookingRow) => <span className="text-sm text-text">{booking.interest}</span>
    },
    {
      key: 'party_size',
      header: 'Party',
      sortable: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => (a.party_size ?? 0) - (b.party_size ?? 0),
      cell: (booking: UnifiedCustomerBookingRow) => (
        <span className="text-sm text-text">{booking.party_size ?? '-'}</span>
      )
    },
    {
      key: 'amount',
      header: 'Value',
      sortable: true,
      hideOnMobile: true,
      sortFn: (a: UnifiedCustomerBookingRow, b: UnifiedCustomerBookingRow) => (a.amount ?? 0) - (b.amount ?? 0),
      cell: (booking: UnifiedCustomerBookingRow) => (
        <span className="text-sm text-text">{booking.amount != null ? formatCurrency(booking.amount) : '-'}</span>
      )
    }
  ], [])

  const customerName = customer ? `${customer.first_name} ${customer.last_name || ''}`.trim() : ''

  // One header for every state, so the page does not jump when the customer arrives. A
  // customer's page is a child page: the back button, not the Customers tab row.
  const layoutProps = {
    title: customerName || 'Customer',
    backButton: { label: CUSTOMERS_BACK_LABEL, href: '/customers' },
  }

  if (loading) {
    return <PageLayout {...layoutProps} loading loadingLabel="Loading customer" />
  }

  if (!customer) {
    return (
      <PageLayout
        {...layoutProps}
        error="The requested customer could not be found."
        onRetry={() => void loadData()}
      />
    )
  }

  const smsState = customer.sms_opt_in !== false ? 'active' : 'inactive'
  const whatsAppState = customer.whatsapp_opt_in === true ? 'active' : 'inactive'
  const emailMarketingOn = Boolean(emailBlock?.marketingOptIn && !emailBlock.marketingOptedOutAt)
  const emailMarketingLabel = emailMarketingOn
    ? 'Opted In'
    : emailBlock?.marketingOptedOutAt
      ? 'Unsubscribed'
      : 'Not Opted In'
  const emailMarketingTone = emailMarketingOn ? 'success' : 'neutral'

  return (
    <PageLayout
      {...layoutProps}
      subtitle={customer.mobile_number || 'No mobile number'}
      headerActions={
        (canEmailCustomer && customer.email) || canMergeCustomers ? (
          <>
            {canEmailCustomer && customer.email && (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={openCustomerEmail}
              >
                Email Customer
              </Button>
            )}
            {canMergeCustomers && (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => setIsMergingCustomer(true)}
              >
                Merge into...
              </Button>
            )}
          </>
        ) : undefined
      }
    >
        {/*
          Details and notes come first in the markup so that on a phone they sit above the
          message thread. From xl up the thread takes the left two columns and both side blocks
          stack in the third. Each grid item carries min-w-0: without it a long email address
          widens the single phone column past the screen.
        */}
        <div className="grid gap-6 xl:grid-cols-3">
          <div className="min-w-0 space-y-6 xl:col-start-3 xl:row-start-1">
            <Card>
              <CardHeader
                title="Customer Details"
                action={
                  canManageCustomers ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => setIsEditingCustomer(true)}
                    >
                      Edit Details
                    </Button>
                  ) : undefined
                }
              />
              <CardBody className="space-y-4">
                <dl className="space-y-3 text-sm">
                  <div className="flex items-start justify-between gap-4">
                    <dt className="font-medium text-text-muted">Name</dt>
                    <dd className="text-right text-text">{customerName || 'No name'}</dd>
                  </div>
                  <div className="flex items-start justify-between gap-4">
                    <dt className="font-medium text-text-muted">Mobile</dt>
                    <dd className="text-right text-text">
                      {customer.mobile_number || <span className="text-text-soft italic">No mobile number</span>}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-4">
                    <dt className="font-medium text-text-muted">Email</dt>
                    <dd className="min-w-0 break-all text-right text-text">
                      {customer.email || <span className="text-text-soft italic">No email</span>}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-4">
                    <dt className="font-medium text-text-muted">Customer since</dt>
                    <dd className="text-right text-text">{formatDateForMetric(customer.created_at)}</dd>
                  </div>
                </dl>

                {hasPermission('customers', 'manage') && (
                  <div className="space-y-2 border-t border-border pt-4">
                    <SubHeading>Labels</SubHeading>
                    <CustomerLabelSelector
                      customerId={customer.id}
                      canEdit
                      initialLabels={availableLabels}
                      initialAssignments={customerLabelAssignments}
                      onLabelsChange={(updatedAssignments) => {
                        setCustomerLabelAssignments(updatedAssignments)
                      }}
                    />
                  </div>
                )}
              </CardBody>
            </Card>

            {canManageCustomers && (
              <Card>
                <CardHeader
                  title="Internal Notes"
                  subtitle="Visible to staff only, not shared with the customer"
                  action={
                    !isEditingNotes ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setIsEditingNotes(true)}
                      >
                        Edit
                      </Button>
                    ) : undefined
                  }
                />
                <CardBody>
                  {isEditingNotes ? (
                    <div className="space-y-3">
                      <Textarea
                        rows={4}
                        value={notesValue}
                        onChange={(e) => setNotesValue(e.target.value)}
                        placeholder="Add internal notes about this customer..."
                        aria-label="Internal notes"
                      />
                      <FormFooter>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isSavingNotes}
                          onClick={() => {
                            setNotesValue(customer.internal_notes ?? '')
                            setIsEditingNotes(false)
                          }}
                        >
                          Cancel
                        </Button>
                        <Button size="sm" variant="primary" onClick={handleSaveNotes} loading={isSavingNotes}>
                          Save Notes
                        </Button>
                      </FormFooter>
                    </div>
                  ) : (
                    <p className="text-sm text-text whitespace-pre-wrap">
                      {customer.internal_notes || <span className="text-text-soft italic">No notes added</span>}
                    </p>
                  )}
                </CardBody>
              </Card>
            )}
          </div>

          <Card className="min-w-0 xl:col-span-2 xl:col-start-1 xl:row-span-2 xl:row-start-1">
            <CardHeader
              title="Messages"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={loadMessages}
                  loading={messagesLoading}
                >
                  Refresh
                </Button>
              }
            />
            <MessageThread
              messages={messages}
              customerId={customer.id}
              customerName={customerName}
              canReply={customer.sms_opt_in !== false}
              onMessageSent={async () => {
                await loadMessages()
              }}
            />
          </Card>

          <div className="min-w-0 space-y-6 xl:col-start-3 xl:row-start-2">
            <Card>
              <CardHeader
                title="Contact Preferences"
                subtitle="Whether each way of reaching this customer is switched on, and how it is doing"
              />
              <div className="divide-y divide-border">
                <section aria-label="SMS" className="space-y-4 px-pad-card py-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <Icon name="message" size={20} className="text-text-subtle" />
                      <Badge tone={CONTACT_CHANNEL_TONE[smsState]}>
                        SMS {smsState === 'active' ? 'Active' : 'Inactive'}
                      </Badge>
                    </div>
                    {canManageContactPreferences && (
                      <Button
                        onClick={handleToggleSms}
                        loading={togglingSmsSetting}
                        variant={customer.sms_opt_in !== false ? 'secondary' : 'primary'}
                        size="sm"
                      >
                        {customer.sms_opt_in !== false ? 'Deactivate SMS' : 'Activate SMS'}
                      </Button>
                    )}
                  </div>
                  {customer.sms_delivery_failures != null && customer.sms_delivery_failures > 0 && (
                    <p className="text-sm text-warning-fg">
                      {customer.sms_delivery_failures} failed deliveries
                    </p>
                  )}
                  {(smsStats || customer.sms_deactivation_reason) && (
                    <div className="space-y-4">
                      {smsStats && (
                        <dl className="grid gap-4 sm:grid-cols-2">
                          <div>
                            <dt className="text-sm font-medium text-text-muted">Total Messages</dt>
                            <dd className="mt-1 text-sm text-text">{smsStats.stats?.totalMessages || 0}</dd>
                          </div>
                          <div>
                            <dt className="text-sm font-medium text-text-muted">Delivered</dt>
                            <dd className="mt-1 text-sm text-text">{smsStats.stats?.deliveredMessages || 0}</dd>
                          </div>
                          <div>
                            <dt className="text-sm font-medium text-text-muted">Failed</dt>
                            <dd className="mt-1 text-sm text-text">{smsStats.stats?.failedMessages || 0}</dd>
                          </div>
                          <div>
                            <dt className="text-sm font-medium text-text-muted">Delivery Rate</dt>
                            <dd className="mt-1 text-sm text-text">{smsStats.stats?.deliveryRate || 0}%</dd>
                          </div>
                        </dl>
                      )}

                      {customer.sms_deactivation_reason && (
                        <Alert tone="danger" title="Auto-deactivated">
                          {customer.sms_deactivation_reason}
                          {customer.last_sms_failure_reason && (
                            <p className="mt-1">
                              Last error: {customer.last_sms_failure_reason}
                            </p>
                          )}
                        </Alert>
                      )}
                    </div>
                  )}
                </section>

                <section aria-label="WhatsApp" className="space-y-4 px-pad-card py-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <Icon name="message" size={20} className="text-text-subtle" />
                      <Badge tone={CONTACT_CHANNEL_TONE[whatsAppState]}>
                        WhatsApp {whatsAppState === 'active' ? 'Active' : 'Inactive'}
                      </Badge>
                    </div>
                    {canManageWhatsAppOptIn && (
                      <Button
                        onClick={handleToggleWhatsApp}
                        loading={togglingWhatsAppSetting}
                        variant={customer.whatsapp_opt_in === true ? 'secondary' : 'primary'}
                        size="sm"
                      >
                        {customer.whatsapp_opt_in === true ? 'Deactivate WhatsApp' : 'Activate WhatsApp'}
                      </Button>
                    )}
                  </div>
                  <dl className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <dt className="text-sm font-medium text-text-muted">Status</dt>
                      <dd className="mt-1 text-sm text-text">{customer.whatsapp_status || 'unknown'}</dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-text-muted">Failed</dt>
                      <dd className="mt-1 text-sm text-text">{customer.whatsapp_delivery_failures || 0}</dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-text-muted">Last success</dt>
                      <dd className="mt-1 text-sm text-text">
                        {customer.last_successful_whatsapp_at ? formatLondonDateTime(customer.last_successful_whatsapp_at) : 'Never'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-text-muted">Last inbound</dt>
                      <dd className="mt-1 text-sm text-text">
                        {customer.last_whatsapp_inbound_at ? formatLondonDateTime(customer.last_whatsapp_inbound_at) : 'Never'}
                      </dd>
                    </div>
                  </dl>
                  {customer.last_whatsapp_failure_reason && (
                    <p className="text-sm text-warning-fg">
                      Last failure: {customer.last_whatsapp_failure_reason}
                    </p>
                  )}
                </section>

                {/*
                  Email has no on/off button here: a customer's marketing email choice is theirs,
                  recorded when they opt in or unsubscribe, and nothing on this page writes it.
                  Reading it needs customers view_contact_preferences, which the Deputy role
                  does not hold: they are shown no email line, not a message that reads as a fault.
                */}
                {canViewContactPreferences && (
                <section aria-label="Email" className="space-y-3 px-pad-card py-4">
                  <div className="flex items-center gap-3">
                    <Icon name="mail" size={20} className="text-text-subtle" />
                    {!customer.email ? (
                      <Badge>No Email Address</Badge>
                    ) : emailBlock ? (
                      <Badge tone={emailMarketingTone}>Marketing Email {emailMarketingLabel}</Badge>
                    ) : (
                      <span className="text-sm text-text-muted">
                        {emailBlockLoading ? 'Checking email status' : 'Email status not available'}
                      </span>
                    )}
                  </div>
                  {customer.email && emailBlock && (
                    <>
                      <p className="text-sm text-text">
                        Delivery: <span className="font-medium">{emailBlock.emailStatus ?? 'unknown'}</span>
                        {emailBlock.deliveryFailures > 0
                          ? ` (${emailBlock.deliveryFailures} failed ${emailBlock.deliveryFailures === 1 ? 'send' : 'sends'})`
                          : ''}
                      </p>
                      {(emailBlock.suppressed || emailBlock.deactivatedAt) && (
                        <Alert tone="danger" size="sm">
                          Email to this address is blocked
                          {emailBlock.suppressionReason ? ` (${emailBlock.suppressionReason})` : ''}
                          {emailBlock.lastFailureReason ? `: ${emailBlock.lastFailureReason}` : '.'}
                        </Alert>
                      )}
                    </>
                  )}
                </section>
                )}
              </div>
            </Card>

            {canViewConsentAudit && (
              <Card>
                <CardHeader
                  title="Consent Audit"
                  subtitle="Recent contact preference evidence for this customer"
                  action={
                    canExportConsentAudit ? (
                      <Button size="sm" variant="secondary" onClick={handleExportConsentAudit}>
                        Export CSV
                      </Button>
                    ) : undefined
                  }
                />
                {consentAudit.length === 0 ? (
                  <CardBody>
                    <Empty size="sm" title="No consent records yet" />
                  </CardBody>
                ) : (
                  <ul className="divide-y divide-border">
                    {consentAudit.slice(0, 8).map((row) => (
                      <li key={row.id} className="px-pad-card py-3 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-text">
                            {formatLabel(row.channel)} {formatLabel(row.purpose)}
                          </span>
                          <Badge size="sm">{formatLabel(row.status)}</Badge>
                        </div>
                        <p className="mt-1 text-xs text-text-muted">
                          {row.captured_at ? formatLondonDateTime(row.captured_at) : 'Unknown time'} by {formatLabel(row.source)}
                        </p>
                        <p className="mt-1 text-xs text-text-muted">
                          {formatLabel(row.capture_method)} - {row.consent_text_version || 'no version'}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            )}
          </div>
        </div>

        <Section
          title="Guest Profile Insights"
          description="Booking patterns and preferences pulled from event, table, private, and parking data"
        >
          <div className="space-y-6">
            <StatGrid columns={4}>
              <Stat label="Total bookings" value={bookingInsights.totalBookings} />
              <Stat label="Upcoming bookings" value={bookingInsights.upcomingCount} />
              <Stat
                label="Average party size"
                value={bookingInsights.averagePartySize != null ? bookingInsights.averagePartySize.toFixed(1) : 'N/A'}
              />
              <Stat
                label="Private booking value"
                value={bookingInsights.totalPrivateValue > 0 ? formatCurrency(bookingInsights.totalPrivateValue) : 'N/A'}
              />
              <Stat label="Event seats booked" value={bookingInsights.totalEventSeats} />
              <Stat label="Reminder-only events" value={bookingInsights.reminderOnlyEvents} />
              <Stat label="First booking" value={formatDateForMetric(bookingInsights.firstBooking?.booking_datetime)} />
              <Stat label="Most recent booking" value={formatDateForMetric(bookingInsights.latestBooking?.booking_datetime)} />
            </StatGrid>

            <div className="grid gap-6 lg:grid-cols-3">
              <Card>
                <CardHeader title="Behaviour Signals" />
                <CardBody>
                  <div className="space-y-2 text-sm text-text">
                    <p>
                      Favourite category:{' '}
                      <span className="font-medium">
                        {bookingInsights.topCategory
                          ? `${bookingInsights.topCategory.category_name} (${bookingInsights.topCategory.times_attended})`
                          : 'No attendance data'}
                      </span>
                    </p>
                    <p>
                      Top interest:{' '}
                      <span className="font-medium">
                        {bookingInsights.topInterest
                          ? `${bookingInsights.topInterest[0]} (${bookingInsights.topInterest[1]})`
                          : 'N/A'}
                      </span>
                    </p>
                    <p>
                      Preferred table purpose:{' '}
                      <span className="font-medium">
                        {bookingInsights.topTablePurpose
                          ? `${bookingInsights.topTablePurpose[0]} (${bookingInsights.topTablePurpose[1]})`
                          : 'N/A'}
                      </span>
                    </p>
                    <p>
                      Preferred booking day:{' '}
                      <span className="font-medium">
                        {bookingInsights.preferredDay
                          ? `${bookingInsights.preferredDay[0]} (${bookingInsights.preferredDay[1]})`
                          : 'N/A'}
                      </span>
                    </p>
                    <p>
                      Disrupted bookings:{' '}
                      <span className="font-medium">{bookingInsights.disruptedBookings}</span>
                    </p>
                  </div>
                </CardBody>
              </Card>

              <Card>
                <CardHeader title="Event Category Preferences" />
                <CardBody>
                  {topCategoryPreferences.length === 0 ? (
                    <Empty size="sm" title="No event preferences yet" />
                  ) : (
                    <div className="space-y-3">
                      {topCategoryPreferences.map((preference) => (
                        <div key={preference.category_id}>
                          <div className="mb-1 flex items-center justify-between text-xs text-text-muted">
                            <span>{preference.category_name}</span>
                            <span>{preference.times_attended}</span>
                          </div>
                          <div className="h-2 rounded-pill bg-border">
                            <div
                              className="h-2 rounded-pill bg-chart-1"
                              style={{
                                width: `${Math.max((preference.times_attended / maxCategoryAttendance) * 100, 6)}%`
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardBody>
              </Card>

              <Card>
                <CardHeader title="Booking Mix" />
                <CardBody className="space-y-4">
                  {/* The by-type counts used to sit in their own Booking Snapshot card in the side column. */}
                  <div className="space-y-2">
                    <SubHeading>By type</SubHeading>
                    {([
                      ['Event bookings', bookingInsights.sourceCounts.event],
                      ['Table bookings', bookingInsights.sourceCounts.table],
                      ['Private bookings', bookingInsights.sourceCounts.private],
                      ['Parking bookings', bookingInsights.sourceCounts.parking],
                    ] as const).map(([label, count]) => (
                      <div key={label} className="flex items-center justify-between text-sm text-text">
                        <span>{label}</span>
                        <span className="font-medium">{count}</span>
                      </div>
                    ))}
                  </div>
                  <div className="space-y-2 border-t border-border pt-4">
                    <SubHeading>By status</SubHeading>
                    {bookingInsights.statusMix.length === 0 ? (
                      <Empty size="sm" title="No booking statuses yet" />
                    ) : (
                      bookingInsights.statusMix.map(([status, count]) => (
                        <div key={status} className="flex items-center justify-between text-sm text-text">
                          <span>{status}</span>
                          <span className="font-medium">{count}</span>
                        </div>
                      ))
                    )}
                  </div>
                </CardBody>
              </Card>
            </div>
          </div>
        </Section>

        <Card>
          <CardHeader
            title="All Bookings"
            subtitle="Filter and sort every booking tied to this customer to understand what they attend most"
            action={
              <Badge size="sm">
                {filteredBookings.length} of {unifiedBookings.length}
              </Badge>
            }
          />
          {bookingLoadErrors.length > 0 ? (
            // A failed query used to drop that booking type silently (BK-092).
            <CardBody className="border-b border-border">
              <Alert tone="danger" title="Some bookings could not be loaded">
                These are missing from the list and the figures above: {bookingLoadErrors.join(', ')}. Reload the
                page to try again before relying on this customer&apos;s history.
              </Alert>
            </CardBody>
          ) : null}
          {/* Filters sit directly above the table they filter. */}
          <CardBody className="border-b border-border">
            <div className="flex flex-wrap items-end gap-3">
              <SearchInput
                value={bookingSearch}
                onSearch={setBookingSearch}
                placeholder="Search booking type, status, reference..."
                aria-label="Search bookings"
                debounceDelay={150}
                className="w-full sm:w-72"
              />

              <Select
                aria-label="Booking type"
                value={bookingTypeFilter}
                onChange={(event) => setBookingTypeFilter(event.target.value as BookingSource | 'all')}
                options={[
                  { value: 'all', label: 'All booking types' },
                  { value: 'event', label: 'Event bookings' },
                  { value: 'table', label: 'Table bookings' },
                  { value: 'private', label: 'Private bookings' },
                  { value: 'parking', label: 'Parking bookings' },
                ]}
              />

              <Select
                aria-label="When"
                value={bookingTimeFilter}
                onChange={(event) => setBookingTimeFilter(event.target.value as 'all' | 'upcoming' | 'past')}
                options={[
                  { value: 'all', label: 'All time' },
                  { value: 'upcoming', label: 'Upcoming only' },
                  { value: 'past', label: 'Past only' },
                ]}
              />

              <Select
                aria-label="Status"
                value={bookingStatusFilter}
                onChange={(event) => setBookingStatusFilter(event.target.value)}
              >
                <option value="all">All statuses</option>
                {bookingStatusOptions.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </Select>

              <Select
                aria-label="Interest"
                value={bookingInterestFilter}
                onChange={(event) => setBookingInterestFilter(event.target.value)}
              >
                <option value="all">All interests</option>
                {bookingInterestOptions.map((interest) => (
                  <option key={interest} value={interest}>
                    {interest}
                  </option>
                ))}
              </Select>
            </div>
          </CardBody>
          <DataTable
            data={filteredBookings}
            columns={bookingColumns}
            getRowKey={(booking) => booking.key}
            bordered={false}
            className="max-shell:p-4"
            emptyMessage={
              unifiedBookings.length === 0
                ? bookingLoadErrors.length > 0 ? 'Bookings could not be loaded' : 'No bookings yet'
                : 'No bookings match these filters'
            }
            emptyDescription={
              unifiedBookings.length === 0
                ? bookingLoadErrors.length > 0
                  ? 'Reload the page to try again.'
                  : 'This customer has not made a booking yet.'
                : 'Clear one or more filters to see more bookings.'
            }
          />
        </Card>

        <Modal
          open={isEditingCustomer}
          onClose={() => {
            if (savingCustomer) return
            setIsEditingCustomer(false)
          }}
          title="Edit Customer"
          footer={
            <>
              <Button
                variant="secondary"
                type="button"
                onClick={() => setIsEditingCustomer(false)}
                disabled={savingCustomer}
              >
                Cancel
              </Button>
              <Button variant="primary" type="submit" form={EDIT_CUSTOMER_FORM_ID} loading={savingCustomer}>
                Save Changes
              </Button>
            </>
          }
        >
          <CustomerForm
            formId={EDIT_CUSTOMER_FORM_ID}
            customer={customer}
            onSubmit={handleUpdateCustomer}
            onCancel={() => setIsEditingCustomer(false)}
          />
        </Modal>

        <UpdateBookingContactsModal
          customerId={customer?.id ?? null}
          offers={bookingsWithOldContact}
          onClose={() => setBookingsWithOldContact([])}
        />

        <Modal
          open={isEmailingCustomer}
          onClose={() => {
            if (sendingEmail) return
            setIsEmailingCustomer(false)
          }}
          title={`Email ${customerName}`}
          footer={
            <>
              <Button
                variant="secondary"
                type="button"
                onClick={() => setIsEmailingCustomer(false)}
                disabled={sendingEmail}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="button"
                onClick={handleSendCustomerEmail}
                loading={sendingEmail}
                disabled={!emailSubject.trim() || !emailBody.trim()}
              >
                Send Email
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            {customer.email && (
              <p className="text-sm text-text-muted">
                Sending to <span className="font-medium">{customer.email}</span>
              </p>
            )}

            {/*
              WHAT THIS BOX IS FOR, stated before the fields.

              This send carries no unsubscribe header and is not part of the marketing
              audience, so it is a service message about this customer's own business with
              us. The label says so because the box gave no clue: a member of staff could
              write a "come to the quiz on Friday" message to somebody who had unsubscribed,
              and nothing on screen would stop or even mention it.
            */}
            <Alert tone="info" size="sm" role="status">
              Service messages only. Use this for something to do with this customer, a
              booking, a payment or a reply. Anything promotional goes out as a marketing
              campaign, which carries the unsubscribe link.
            </Alert>

            {emailBlockLoading && (
              <PageLoading inline label="Checking contact preferences" className="py-4" />
            )}

            {emailBlock && (
              <div className="space-y-2 text-sm">
                <p className="text-text">
                  Marketing email:{' '}
                  <span className="font-medium">
                    {emailBlock.marketingOptIn && !emailBlock.marketingOptedOutAt
                      ? 'opted in'
                      : emailBlock.marketingOptedOutAt
                        ? 'unsubscribed'
                        : 'not opted in'}
                  </span>
                </p>
                <p className="text-text">
                  Delivery: <span className="font-medium">{emailBlock.emailStatus ?? 'unknown'}</span>
                  {emailBlock.deliveryFailures > 0
                    ? ` (${emailBlock.deliveryFailures} failed ${emailBlock.deliveryFailures === 1 ? 'send' : 'sends'})`
                    : ''}
                </p>

                {/*
                  WARN, DO NOT BLOCK. A service message to somebody who has unsubscribed from
                  marketing is entirely legitimate, and the staff member writing it can see
                  the conversation this is part of. Blocking the send would stop real replies;
                  saying nothing is how a marketing message gets sent to somebody who asked us
                  to stop. So it says it plainly and leaves the decision with the person.
                */}
                {(!emailBlock.marketingOptIn || emailBlock.marketingOptedOutAt) && (
                  <Alert tone="warning" size="sm">
                    This customer has not opted in to marketing email. Keep this message about
                    their booking or their enquiry.
                  </Alert>
                )}

                {(emailBlock.suppressed || emailBlock.deactivatedAt) && (
                  <Alert tone="danger" size="sm">
                    Email to this address is blocked
                    {emailBlock.suppressionReason ? ` (${emailBlock.suppressionReason})` : ''}
                    {emailBlock.lastFailureReason ? `: ${emailBlock.lastFailureReason}` : '.'} It
                    will not send until the block is cleared.
                    {canManageCustomers && (
                      <div className="mt-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={handleClearEmailBlock}
                          loading={clearingEmailBlock}
                          disabled={sendingEmail}
                        >
                          Clear the Block and Try This Address Again
                        </Button>
                      </div>
                    )}
                  </Alert>
                )}
              </div>
            )}

            <Input
              label="Subject"
              value={emailSubject}
              onChange={(event) => setEmailSubject(event.target.value)}
              placeholder="Subject"
              disabled={sendingEmail}
            />
            <Textarea
              label="Message"
              value={emailBody}
              onChange={(event) => setEmailBody(event.target.value)}
              placeholder="Write your message…"
              rows={8}
              disabled={sendingEmail}
            />
          </div>
        </Modal>

        {canMergeCustomers && (
          <MergeCustomerDialog
            open={isMergingCustomer}
            onClose={() => setIsMergingCustomer(false)}
            customerId={customer.id}
            customerName={customerName}
          />
        )}
    </PageLayout>
  )
}
