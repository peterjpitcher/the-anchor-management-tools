/**
 * The customer page's data, as the server loader hands it to the client blocks. Plain objects
 * only (no class instances or Maps), so every value crosses the server/client boundary as is.
 */

export type BookingSource = 'event' | 'table' | 'private' | 'parking'

export const BOOKING_SOURCES: readonly BookingSource[] = ['event', 'table', 'private', 'parking']

export interface CustomerDetail {
  id: string
  firstName: string
  lastName: string | null
  email: string | null
  mobileNumber: string | null
  createdAt: string
  smsOptIn: boolean | null
  smsDeliveryFailures: number | null
  lastSmsFailureReason: string | null
  lastSuccessfulSmsAt: string | null
  smsDeactivatedAt: string | null
  smsDeactivationReason: string | null
  whatsappOptIn: boolean | null
  whatsappStatus: string | null
  whatsappDeliveryFailures: number | null
  lastWhatsappFailureReason: string | null
  lastSuccessfulWhatsappAt: string | null
  lastWhatsappInboundAt: string | null
  internalNotes: string | null
  mergedIntoCustomerId: string | null
}

/** The customer this record was merged into, for the "Merged into" notice. */
export interface MergedIntoCustomer {
  id: string
  name: string
}

/** What the signed-in member of staff may do on this page, checked on the server. */
export interface CustomerPagePermissions {
  canManageCustomers: boolean
  canEditLabels: boolean
  canDeleteCustomers: boolean
  canManageContactPreferences: boolean
  canManageWhatsAppOptIn: boolean
  canViewContactPreferences: boolean
  canViewMessages: boolean
  canMarkMessagesRead: boolean
  canViewConsentAudit: boolean
  canExportConsentAudit: boolean
  canEmailCustomer: boolean
}

export interface UnifiedBookingRow {
  key: string
  id: string
  source: BookingSource
  sourceLabel: string
  title: string
  reference: string | null
  status: string
  /** The stored status, for the badge colour (BK-092). */
  statusKey: string
  /** Where the booking lives, so staff can open it from the profile (BK-181). */
  href: string | null
  interest: string
  partySize: number | null
  amount: number | null
  bookingDatetime: string | null
  bookingTimestamp: number
  bookingDisplay: string
  summary: string
}

export interface CategoryPreference {
  categoryId: string
  categoryName: string
  timesAttended: number
}

export interface BookingInsights {
  sourceCounts: Record<BookingSource, number>
  totalBookings: number
  upcomingCount: number
  firstBookingAt: string | null
  latestBookingAt: string | null
  averagePartySize: number | null
  totalEventSeats: number
  reminderOnlyEvents: number
  totalPrivateValue: number
  topCategory: CategoryPreference | null
  topTablePurpose: [string, number] | null
  topInterest: [string, number] | null
  preferredDay: [string, number] | null
  disruptedBookings: number
  statusMix: Array<[string, number]>
}

/**
 * How many bookings of each type were loaded, and how many there are. Each type is capped at
 * the most recent BOOKINGS_PER_TYPE unless staff ask for them all.
 */
export interface BookingLoadSummary {
  showingAll: boolean
  perTypeLimit: number
  loaded: Record<BookingSource, number>
  /** null when the count could not be read. */
  total: Record<BookingSource, number | null>
  /** Booking types whose query failed: shown as an error, never as 'no bookings' (BK-092). */
  errors: string[]
}

export interface SmsStatsSummary {
  totalMessages: number
  deliveredMessages: number
  failedMessages: number
  deliveryRate: string
}

export interface ConsentAuditEntry {
  id: string
  capturedAt: string | null
  channel: string | null
  purpose: string | null
  status: string | null
  source: string | null
  captureMethod: string | null
  consentTextVersion: string | null
}
