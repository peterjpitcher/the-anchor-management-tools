import type { ContractOutOfDate } from '@/lib/private-bookings/contract-terms'
export type BookingStatus = 'draft' | 'confirmed' | 'completed' | 'cancelled'
export type BookingLayout = 'seated' | 'standing' | 'mixed'
export type FinalDetailsStatus = 'not_requested' | 'requested' | 'complete' | 'incomplete' | 'overdue' | 'manager_reviewed'
export type SupplierStatus = 'not_applicable' | 'requested' | 'incomplete' | 'approved' | 'rejected'
export type WaiverStatus = 'not_required' | 'required' | 'sent' | 'signed' | 'overdue'
export type RiskStatus = 'low' | 'normal' | 'high' | 'gm_approval_required' | 'approved' | 'rejected'
export type EventSheetStatus = 'not_generated' | 'generated' | 'sent_to_staff' | 'locked'
export type PostEventStatus = 'awaiting_inspection' | 'inspection_complete' | 'deduction_discussion' | 'refund_processed' | 'complete'
export type CancellationChannel = 'email' | 'whatsapp' | 'text' | 'phone' | 'in_person' | 'other'
type PaymentMethod = 'cash' | 'card' | 'invoice' | 'paypal'
export type ItemType = 'space' | 'catering' | 'vendor' | 'other'
export type DiscountType = 'percent' | 'fixed'
type PackageType = 'buffet' | 'sit-down' | 'canapes' | 'drinks' | 'pizza' | 'other'
export type PricingModel = 'per_head' | 'total_value' | 'variable' | 'per_jar' | 'per_tray' | 'menu_priced' | 'free'
export type VendorServiceType =
  | 'dj'
  | 'band'
  | 'photographer'
  | 'florist'
  | 'decorator'
  | 'cake'
  | 'entertainment'
  | 'transport'
  | 'equipment'
  | 'other'
type DocumentType = 'contract' | 'invoice' | 'receipt' | 'correspondence' | 'other'
type SmsTriggerType =
  | 'status_change'
  | 'deposit_received'
  | 'payment_received'
  | 'final_payment_received'
  | 'reminder'
  | 'payment_due'
  | 'urgent'
  | 'manual'
  | 'booking_created'
  | 'deposit_request'
  | 'booking_confirmed'
  | 'booking_cancelled'
  | 'booking_expired'
  | 'date_changed'
  | 'event_reminder_14d'
  | 'event_reminder_1d'
  | 'balance_reminder'
  | 'setup_reminder'
  | 'deposit_reminder_7day'
  | 'deposit_reminder_1day'
  | 'balance_reminder_14day'
  | 'booking_completed'

type SmsStatus = 'pending' | 'approved' | 'sent' | 'cancelled' | 'failed'

export interface PrivateBooking {
  id: string
  customer_id?: string
  customer_name: string // Deprecated - use customer_first_name and customer_last_name
  customer_first_name?: string
  customer_last_name?: string
  customer_full_name?: string // Generated column
  contact_phone?: string
  contact_email?: string
  event_date: string
  start_time: string
  setup_date?: string
  setup_time?: string
  end_time?: string
  end_time_next_day?: boolean
  guest_count?: number
  event_type?: string
  status: BookingStatus
  hold_expiry?: string
  date_tbd?: boolean
  cancellation_reason?: string
  cancelled_at?: string
  deposit_amount: number
  deposit_paid_date?: string
  deposit_payment_method?: PaymentMethod
  total_amount: number
  balance_due_date?: string
  final_payment_date?: string
  final_payment_method?: PaymentMethod
  discount_type?: DiscountType
  discount_amount?: number
  discount_reason?: string
  calendar_event_id?: string
  contract_version: number
  internal_notes?: string
  contract_note?: string
  customer_requests?: string
  special_requirements?: string
  accessibility_needs?: string
  has_open_dispute?: boolean
  source?: string
  created_by?: string
  created_at: string
  updated_at: string
  paypal_deposit_order_id?: string
  paypal_deposit_capture_id?: string
  /** What a cancellation promised to refund (BK-065); owed until the refunds recorded reach it. */
  refund_due_amount?: number | null
  /** The London date that refund was promised by. */
  refund_due_by?: string | null
  deposit_refund_status?: string | null
  deposit_waived?: boolean
  deposit_waived_reason?: string
  /**
   * When staff confirmed the deposit amount and the deposit request went (migration
   * 20260911200000). Null means the deposit is still to be confirmed; absent means the column was
   * not read, which counts as confirmed.
   */
  deposit_confirmed_at?: string | null
  /** Who confirmed the deposit; null for bookings confirmed before 11 September 2026. */
  deposit_confirmed_by?: string | null
  /** The invoice raised for this booking, if any. One invoice per booking. */
  invoice_id?: string | null
  /** When the invoice email was successfully sent. Mirrors invoices.sent_at. */
  invoice_sent_at?: string | null
  /**
   * How the deposit was treated on the invoice.
   * `held_separately` is the contract default: refundable, never deducted.
   * `deducted` applies it to the invoice as a payment, for account customers
   * who are billed rather than paying upfront.
   */
  invoice_deposit_treatment?: 'held_separately' | 'deducted' | null
  contract_sent_at?: string
  contract_sent_to?: string
  contract_accepted_at?: string
  /** The terms the contract last sent named (contract-terms.ts, BK-154). */
  contract_terms?: unknown
  /** The room a website enquiry asked for (BK-188). It does not hold the room. */
  requested_space_id?: string | null
  /** Its name, filled in by getBookingById. */
  requested_space_name?: string | null
  /** Booking page links issued before this are switched off (BK-204). */
  portal_links_revoked_at?: string | null
  contract_acceptance_method?: string
  // Enquiry intake (SOP pack §9)
  layout?: BookingLayout
  guest_count_adults?: number
  guest_count_under_18?: number
  bar_tab_required?: boolean
  bar_tab_limit?: number
  bar_tab_prepaid_amount?: number
  bar_tab_preauth_reference?: string
  outside_food?: boolean
  high_power_equipment?: boolean
  high_power_equipment_approved_at?: string
  decorations_plan?: string
  dogs_expected?: boolean
  special_risk_notes?: string
  communication_preference?: string
  cleardown_time?: string
  // Kitchen covers for pacing (owner decision D29): null counts automatically.
  kitchen_covers?: number | null
  kitchen_food_time?: string | null
  // Workflow flags (SOP pack §8)
  final_details_status?: FinalDetailsStatus
  supplier_status?: SupplierStatus
  waiver_status?: WaiverStatus
  risk_status?: RiskStatus
  event_sheet_status?: EventSheetStatus
  post_event_status?: PostEventStatus
  // Cancellation capture (SOP pack §14)
  cancellation_channel?: CancellationChannel
  cancellation_received_at?: string
  cancellation_evidence_document_id?: string
  cancelled_by?: string
  // Record locking (SOP pack §27)
  locked_at?: string
  locked_reason?: string
  locked_by?: string
}

export interface VenueSpace {
  id: string
  name: string
  description?: string
  capacity_seated?: number
  capacity_standing?: number
  rate_per_hour: number
  minimum_hours: number
  setup_fee: number
  /** VAT rate (%) — stored rates are net (SOP 2026-07) */
  vat_rate?: number
  /** Whole-venue space (e.g. Entire Pub) — booking it blocks every other space (SOP §6) */
  blocks_all_spaces?: boolean
  active: boolean
  display_order: number
  created_at: string
  updated_at: string
}

export interface CateringPackage {
  id: string
  name: string
  summary?: string
  includes?: string
  served?: string
  good_to_know?: string
  guest_description?: string
  serving_style?: PackageType
  category: 'food' | 'drink' | 'addon' | 'self_catering' | 'other'
  pricing_model?: PricingModel
  cost_per_head: number
  minimum_guests: number
  maximum_guests?: number
  dietary_notes?: string
  /** VAT rate (%) — stored prices are net (SOP 2026-07) */
  vat_rate?: number
  /** Booking this package requires the self-catering / outside-food waiver (SOP §21) */
  requires_waiver?: boolean
  /** Allergy details must be captured before the event when booked (SOP §22) */
  requires_allergy_capture?: boolean
  /** Seasonal package — availability window managed in settings */
  seasonal?: boolean
  active: boolean
  display_order: number
  created_at: string
  updated_at: string
}

export interface Vendor {
  id: string
  name: string
  company_name?: string
  service_type: VendorServiceType
  contact_name?: string
  contact_phone?: string
  contact_email?: string
  website?: string
  typical_rate?: string
  /** Not a database column. The vendor actions work it out from typical_rate with sanitizeMoneyString. */
  typical_rate_normalized?: string | null
  notes?: string
  preferred: boolean
  active: boolean
  created_at: string
  updated_at: string
}

export interface PrivateBookingItem {
  id: string
  booking_id: string
  item_type: ItemType
  space_id?: string
  package_id?: string
  vendor_id?: string
  description: string
  quantity: number
  unit_price: number
  /** VAT rate (%) snapshotted from the source package/space; unit prices are net */
  vat_rate?: number
  discount_type?: DiscountType
  discount_value?: number
  discount_reason?: string
  line_total: number
  notes?: string
  created_at: string
  display_order?: number
  // Relations
  space?: VenueSpace
  package?: CateringPackage
  vendor?: Vendor
}

export interface PrivateBookingSmsQueue {
  id: string
  booking_id: string
  trigger_type: SmsTriggerType
  recipient_phone: string
  message_body: string
  status: SmsStatus
  approved_by?: string
  approved_at?: string
  sent_at?: string
  twilio_sid?: string
  error_message?: string
  created_at: string
  created_by?: string
  metadata?: Record<string, unknown>
  // Relations
  booking?: PrivateBooking
}

interface PrivateBookingDocument {
  id: string
  booking_id: string
  document_type: DocumentType
  file_name: string
  storage_path: string
  mime_type?: string
  file_size_bytes?: number
  version: number
  generated_at: string
  generated_by?: string
  metadata?: Record<string, unknown>
}

interface PrivateBookingAudit {
  id: string
  booking_id: string
  action: string
  field_name?: string
  old_value?: string
  new_value?: string
  metadata?: Record<string, unknown>
  performed_by?: string
  performed_at: string
}

export interface PrivateBookingAuditWithUser extends PrivateBookingAudit {
  performed_by_profile?: {
    id: string
    full_name?: string | null
    email?: string | null
  }
}

export interface PrivateBookingPayment {
  id: string
  booking_id: string
  amount: number
  method: PaymentMethod | 'bank_transfer' | 'cheque' | 'other'
  notes?: string
  recorded_by?: string
  created_at: string
  source?: 'booking' | 'invoice'
  invoice_id?: string
  readonly?: boolean
}

// Extended types with relations
export interface PrivateBookingWithDetails extends PrivateBooking {
  /**
   * True when the money was removed on the server because the user lacks
   * private_bookings.view_pricing (pricing-visibility.ts). Every amount is then 0 or absent
   * and must not be shown.
   */
  pricing_hidden?: boolean
  /**
   * Only with pricing_hidden: whether the contract the customer holds is out of date, worked out
   * on the server from the booking before its money was removed (the stripped prices would make
   * every priced contract look changed). No amounts, only which terms changed. Undefined when
   * pricing is visible: the page works it out itself then.
   */
  contract_stale?: ContractOutOfDate | null
  /**
   * Set by the list query when this booking's invoice link is broken (payment-ledger.ts): its
   * balance cannot be worked out, and the row says so instead of the whole list failing.
   */
  payment_ledger_error?: string | null
  applied_deposit_amount?: number
  items?: PrivateBookingItem[]
  customer?: {
    id: string
    first_name: string
    last_name: string
    email?: string
    phone?: string
  }
  calculated_total?: number
  /** VAT on the discounted net total (stored prices are net) */
  vat_amount?: number
  /** Customer-payable total including VAT (excludes the deposit) */
  supplementary_charges_total?: number
  invoice_balance_total?: number
  invoice_credits_total?: number
  gross_total?: number
  total_balance_paid?: number
  balance_remaining?: number
  payment_status?: 'Fully Paid' | 'Partially Paid' | 'Unpaid'
  deposit_status?: 'Paid' | 'Required' | 'Not Required'
  /** Set by the list query: the deposit is still to be confirmed to the guest. */
  deposit_awaiting_confirmation?: boolean
  /**
   * Set by the list query for draft and confirmed hires (review BK-005, BK-006, BK-007): what is
   * stopping the hire being confirmed, or is wrong with a confirmed one. Null when it could not
   * be read.
   */
  hire_attention?: {
    /** no_room, no_guest_count, over_capacity. */
    roomProblems: string[]
    /** The deposit is paid and the booking is still a draft. */
    paidNotConfirmed: boolean
    /** Where the contract is: accepted, sent, or not sent (review BK-006). */
    contract: 'accepted' | 'sent' | 'not_sent'
    /** Not sent, and the deposit is confirmed, paid or waived: the booking cannot be confirmed (D25). */
    contractNotSentAfterDeposit: boolean
  } | null
  /**
   * Set by the list query for draft and confirmed hires: what the booking needs next and who it is
   * waiting on (next-step.ts). Null when it could not be worked out, and absent for the rest.
   */
  next_step?: {
    key: string
    headline: string
    waitingOn: 'staff' | 'manager' | 'customer' | 'nobody'
  } | null
  days_until_event?: number
  sms_queue?: PrivateBookingSmsQueue[]
  documents?: PrivateBookingDocument[]
  audit_trail?: PrivateBookingAuditWithUser[]
  /** Set by getBookingById: older history was left out of audit_trail. */
  audit_trail_has_more?: boolean
  payments?: PrivateBookingPayment[]
}

// Form types for creating/updating
interface PrivateBookingFormData {
  customer_name?: string // Deprecated
  customer_first_name: string
  customer_last_name?: string
  customer_id?: string
  contact_phone?: string
  contact_email?: string
  event_date: string
  start_time: string
  setup_date?: string
  setup_time?: string
  end_time?: string
  end_time_next_day?: boolean
  guest_count?: number
  event_type?: string
  internal_notes?: string
  customer_requests?: string
  special_requirements?: string
  accessibility_needs?: string
  source?: string
}

export interface BookingItemFormData {
  item_type: ItemType
  space_id?: string
  package_id?: string
  vendor_id?: string
  description: string
  quantity: number
  unit_price: number
  discount_type?: DiscountType
  discount_value?: number
  discount_reason?: string
  notes?: string
}

// SMS Template types
interface SmsTemplate {
  key: string
  name: string
  body: string
  variables: string[]
  trigger_type?: SmsTriggerType
}

// Summary types for dashboard/reporting
interface BookingSummaryStats {
  total_bookings: number
  bookings_by_status: Record<BookingStatus, number>
  upcoming_events: number
  total_revenue: number
  pending_deposits: number
  overdue_payments: number
}

export type DepositPaymentEntry = {
  id: 'deposit'
  type: 'deposit'
  amount: number
  method: 'cash' | 'card' | 'invoice' | 'paypal'  // all methods valid for deposit
  date: string  // YYYY-MM-DD (London timezone)
  appliedAmount?: number
  readonly?: boolean
  /** Paid through PayPal: money goes back through Process Refund, never by editing the row (BK-069). */
  refundOnly?: boolean
  invoice_id?: string
}

export type BalancePaymentEntry = {
  id: string    // UUID from private_booking_payments.id
  type: 'balance'
  amount: number
  method: PrivateBookingPayment['method']
  date: string  // YYYY-MM-DD (London timezone)
  readonly?: boolean
  invoice_id?: string
}

export type PaymentHistoryEntry = DepositPaymentEntry | BalancePaymentEntry

/**
 * A deposit refund as the booking page's payment history lists it. Kept out of PaymentHistoryEntry
 * on purpose: that list is also the statement a balance reminder email carries, which is money
 * received towards the bill and has no place for money handed back.
 */
export type DepositRefundEntry = {
  id: string    // UUID from payment_refunds.id
  type: 'refund'
  amount: number  // what went back to the customer, as a positive figure
  method: string  // payment_refunds.refund_method
  date: string  // YYYY-MM-DD (London timezone)
  status: 'completed' | 'pending'
}
