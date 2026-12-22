import type { BookingQuestion } from '@/lib/events/booking-questions';
import type { Database as GeneratedDatabase } from './database.generated';
import type { RecruitmentDatabaseExtension } from './database.recruitment';

export interface Event {
  id: string;
  name: string;
  date: string;
  time: string;
  capacity: number | null;
  seated_capacity?: number | null;
  standing_capacity?: number | null;
  resolved_capacity?: number | null;
  resolved_seated_capacity?: number | null;
  resolved_standing_capacity?: number | null;
  seated_remaining?: number | null;
  standing_remaining?: number | null;
  capacity_unavailable?: boolean;
  payment_mode?: 'free' | 'cash_only' | 'prepaid' | null;
  booking_mode?: 'table' | 'general' | 'mixed' | 'communal' | null;
  event_type?: string | null;
  category_id?: string | null;
  created_at: string;
  end_time?: string | null;
  event_status?: string | null;
  performer_name?: string | null;
  performer_type?: string | null;
  price?: number | null;
  price_per_seat?: number | null;
  online_discount_type?: 'fixed' | 'percent' | null;
  online_discount_value?: number | null;
  online_discount_ends_at?: string | null;
  booking_questions?: BookingQuestion[];
  /** Ask for each ticket's name and answers. Null follows the default (paid online in advance). BK-014. */
  collect_guest_details?: boolean | null;
  is_free?: boolean | null;
  booking_url?: string | null;
  // Phase 1 SEO fields
  slug: string;
  short_description?: string | null;
  long_description?: string | null;
  highlights?: string[] | null;
  meta_title?: string | null;
  meta_description?: string | null;
  keywords?: string[] | null;
  hero_image_url?: string | null;
  landscape_image_url?: string | null;
  social_image_url?: string | null;
  story_image_url?: string | null;
  print_poster_url?: string | null;
  table_talker_url?: string | null;
  gallery_image_urls?: string[] | null;
  poster_image_url?: string | null;
  thumbnail_image_url?: string | null;
  promo_video_url?: string | null;
  highlight_video_urls?: string[] | null;
  doors_time?: string | null;
  duration_minutes?: number | null;
  last_entry_time?: string | null;
  brief?: string | null;
  facebook_event_name?: string | null;
  facebook_event_description?: string | null;
  gbp_event_title?: string | null;
  gbp_event_description?: string | null;
  promo_sms_enabled?: boolean;
  /** Event override for the marketing checklist. Null follows the category. */
  marketing_checklist_enabled?: boolean | null;
  bookings_enabled?: boolean;
  booking_cutoff_at?: string | null;
  // Kitchen covers for pacing (owner decision D29): guests eat, how many, and when.
  food_served?: boolean;
  kitchen_covers?: number | null;
  kitchen_food_time?: string | null;
}

export type PerformerSubmissionStatus =
  | 'new'
  | 'shortlisted'
  | 'contacted'
  | 'booked'
  | 'not_a_fit'
  | 'do_not_contact';

interface PerformerSubmission {
  id: string;
  created_at: string;
  updated_at: string;

  full_name: string;
  email: string;
  phone: string;
  bio: string;

  consent_data_storage: boolean;

  status: PerformerSubmissionStatus;
  internal_notes: string | null;

  source: string;
  submitted_ip: string | null;
  user_agent: string | null;
}

export interface EventChecklistStatus {
  id: string;
  event_id: string;
  task_key: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventFAQ {
  id: string;
  event_id: string;
  question: string;
  answer: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export type ReceiptTransactionStatus =
  | 'pending'
  | 'completed'
  | 'auto_completed'
  | 'no_receipt_required'
  | 'cant_find';

// Who decided a vendor or category. `src/lib/receipts/field-protection.ts` says who may overwrite whom.
/** `ai_accepted` is a suggestion a person accepted. It ranks with `manual`. */
export type ReceiptClassificationSource = 'ai' | 'manual' | 'rule' | 'import' | 'invoice' | 'ai_accepted';

export type ReceiptSourceType = 'bank' | 'amex';

export type ReceiptExpenseCategory =
  | 'Total Staff'
  | 'Business Rate'
  | 'Water Rates'
  | 'Heat/Light/Power'
  | 'Premises Repairs/Maintenance'
  | 'Equipment Repairs/Maintenance'
  | 'Gardening Expenses'
  | 'Buildings Insurance'
  | 'Maintenance and Service Plan Charges'
  | 'Licensing'
  | 'Tenant Insurance'
  | 'Entertainment'
  | 'Sky / PRS / Vidimix'
  | 'Marketing/Promotion/Advertising'
  | 'Print/Post Stationary'
  | 'Telephone'
  | 'Travel/Car'
  | 'Waste Disposal/Cleaning/Hygiene'
  | 'Third Party Booking Fee'
  | 'Accountant/StockTaker/Professional Fees'
  | 'Bank Charges/Credit Card Commission'
  | 'Equipment Hire'
  | 'Sundries/Consumables'
  | 'Drinks Gas';

type ReceiptRuleDirection = 'in' | 'out' | 'both';

type ReceiptRuleKind =
  | 'standard'
  | 'payroll'
  | 'tax'
  | 'income_settlement'
  | 'utility'
  | 'bank_fee'
  | 'receipt_not_required';

type ReceiptVendorStatus = 'unconfirmed' | 'confirmed' | 'merged' | 'inactive';

type ReceiptSignalSource = 'rule' | 'ai' | 'human' | 'migration' | 'system';

type ReceiptRuleSuggestionStatus = 'pending' | 'approved' | 'declined' | 'expired';

type ReceiptDuplicateReviewDecision = 'same' | 'different' | 'ignored';

type ReceiptInvoiceMatchStatus =
  | 'matched'
  | 'payment_recorded'
  | 'already_paid'
  | 'missing_invoice'
  | 'multiple_invoice_refs'
  | 'amount_mismatch'
  | 'review_required';

export interface ReceiptBatch {
  id: string;
  uploaded_at: string;
  uploaded_by: string | null;
  original_filename: string;
  source_hash: string | null;
  source_type: ReceiptSourceType;
  row_count: number;
  notes: string | null;
  created_at: string;
  /** `superseded` marks an empty batch left behind by an old repeat upload. */
  status?: 'completed' | 'superseded';
  /** Data records in the file: inserted + duplicate + rejected. Null on batches from before October 2026. */
  records_in_file?: number | null;
  inserted_count?: number | null;
  duplicate_count?: number | null;
  rejected_count?: number;
  rejected_records?: Array<{ record: number; reason: string; message: string; excerpt: string }>;
  repeated_in_file?: number;
  /** Where the work that follows an import (rules, AI, invoice matching) has got to. */
  followup_status?: 'queued' | 'running' | 'done' | 'failed';
  followup_error?: string | null;
  followup_completed_at?: string | null;
}

export interface ReceiptRule {
  id: string;
  name: string;
  description: string | null;
  priority: number;
  kind: ReceiptRuleKind;
  match_description: string | null;
  match_transaction_type: string | null;
  match_direction: ReceiptRuleDirection;
  match_min_amount: number | null;
  match_max_amount: number | null;
  auto_status: ReceiptTransactionStatus;
  is_active: boolean;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  set_vendor_name: string | null;
  set_expense_category: ReceiptExpenseCategory | null;
  /** The rule marks the payment "no category applies". Never set together with a category. */
  set_no_category?: boolean;
  vendor_id: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  deactivated_at: string | null;
  deactivated_by: string | null;
}

export interface ReceiptTransaction {
  id: string;
  batch_id: string | null;
  transaction_date: string;
  details: string;
  transaction_type: string | null;
  amount_in: number | null;
  amount_out: number | null;
  amount_total: number | null;
  balance: number | null;
  dedupe_hash: string;
  source_type: ReceiptSourceType;
  card_member: string | null;
  card_account: string | null;
  merchant_category: string | null;
  merchant_town: string | null;
  external_reference: string | null;
  status: ReceiptTransactionStatus;
  receipt_required: boolean;
  marked_by: string | null;
  marked_by_email: string | null;
  marked_by_name: string | null;
  marked_at: string | null;
  marked_method: string | null;
  rule_applied_id: string | null;
  auto_completed_reason: string | null;
  /** Why the payment is completed with no file on it. */
  completed_reason?: string | null;
  vendor_id: string | null;
  vendor_name: string | null;
  vendor_source: ReceiptClassificationSource | null;
  vendor_rule_id: string | null;
  vendor_updated_at: string | null;
  expense_category: ReceiptExpenseCategory | null;
  /** Decided: this payment takes no expense category. The category is then always empty. */
  no_category_applies?: boolean;
  expense_category_source: ReceiptClassificationSource | null;
  expense_rule_id: string | null;
  expense_updated_at: string | null;
  notes: string | null;
  ai_confidence: number | null;
  ai_suggested_keywords: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReceiptFile {
  id: string;
  transaction_id: string;
  storage_path: string;
  file_name: string;
  mime_type: string | null;
  file_size_bytes: number | null;
  content_hash: string | null;
  hash_verified_at: string | null;
  uploaded_by: string | null;
  uploaded_at: string;
  /** Uploaded by a person, or a copy of one of our own invoices. */
  source?: 'upload' | 'invoice';
  /** The invoice this is a copy of, when `source` is `invoice`. */
  invoice_id?: string | null;
  /** Worked out for the list, not stored: other payments that carry a file with the same bytes. */
  shared_with?: number;
}

export interface ReceiptTransactionLog {
  id: string;
  transaction_id: string;
  previous_status: ReceiptTransactionStatus | null;
  new_status: ReceiptTransactionStatus | null;
  action_type: string;
  note: string | null;
  performed_by: string | null;
  rule_id: string | null;
  performed_at: string;
}

interface ReceiptVendor {
  id: string;
  canonical_name: string;
  vendor_key: string;
  status: ReceiptVendorStatus;
  /** A person is a member of staff or another individual, and is never sent to the AI. */
  kind?: 'business' | 'person';
  /** Where the vendor came from. `unknown` for vendors from before October 2026. */
  origin?: 'unknown' | 'manual' | 'rule' | 'invoice' | 'ai' | 'payroll';
  invoice_vendor_id: string | null;
  merged_into_vendor_id: string | null;
  category_hint: string | null;
  default_expense_category: ReceiptExpenseCategory | string | null;
  created_at: string;
  updated_at: string;
}

interface ReceiptVendorAlias {
  id: string;
  vendor_id: string;
  alias: string;
  alias_key: string;
  source: 'migration' | 'manual' | 'rule' | 'ai' | 'system';
  confidence: number | null;
  created_at: string;
}

export interface ReceiptClassificationSignal {
  id: string;
  transaction_id: string;
  source: ReceiptSignalSource;
  signal_type: string;
  prior_vendor_id: string | null;
  new_vendor_id: string | null;
  prior_vendor_name: string | null;
  new_vendor_name: string | null;
  prior_expense_category: ReceiptExpenseCategory | string | null;
  new_expense_category: ReceiptExpenseCategory | string | null;
  prior_status: ReceiptTransactionStatus | null;
  new_status: ReceiptTransactionStatus | null;
  rule_id: string | null;
  ai_confidence: number | null;
  payload: Record<string, unknown>;
  performed_by: string | null;
  performed_at: string;
}

export interface ReceiptRuleSuggestion {
  id: string;
  status: ReceiptRuleSuggestionStatus;
  suggested_name: string;
  match_description: string | null;
  match_transaction_type: string | null;
  match_direction: ReceiptRuleDirection;
  match_min_amount: number | null;
  match_max_amount: number | null;
  set_vendor_id: string | null;
  set_vendor_name: string | null;
  set_expense_category: ReceiptExpenseCategory | string | null;
  auto_status: ReceiptTransactionStatus;
  evidence_transaction_ids: string[];
  evidence: Record<string, unknown>;
  approved_rule_id: string | null;
  declined_reason: string | null;
  created_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
}

export interface ReceiptRuleConflict {
  id: string;
  rule_id: string;
  overlapping_rule_id: string;
  overlap_count: number;
  same_priority: boolean;
  sample_transaction_ids: string[];
  detected_at: string;
  resolved_at: string | null;
}

interface ReceiptDuplicateReview {
  id: string;
  transaction_id: string | null;
  duplicate_transaction_id: string | null;
  file_id: string | null;
  duplicate_file_id: string | null;
  review_type: 'transaction' | 'file';
  decision: ReceiptDuplicateReviewDecision;
  reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string;
  created_at: string;
}

interface ReceiptInvoiceMatch {
  id: string;
  receipt_transaction_id: string;
  invoice_id: string | null;
  invoice_payment_id: string | null;
  invoice_number: string;
  match_status: ReceiptInvoiceMatchStatus;
  amount_match: boolean;
  transaction_date: string;
  matched_amount: number | null;
  invoice_total_amount: number | null;
  invoice_paid_amount_before: number | null;
  matched_at: string;
  updated_at: string;
  payload: Record<string, unknown>;
}

interface ReceiptAnomaly {
  id: string;
  anomaly_type: string;
  severity: 'info' | 'low' | 'medium' | 'high';
  vendor_id: string | null;
  vendor_name: string | null;
  transaction_id: string | null;
  detected_at: string;
  resolved_at: string | null;
  payload: Record<string, unknown>;
}

interface AIUsageEvent {
  id: number;
  occurred_at: string;
  context: string | null;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost: number;
}

export type PLTimeframe = '1m' | '3m' | '12m'

export interface PLTarget {
  metric_key: string;
  timeframe: PLTimeframe;
  target_value: number | null;
  updated_at: string;
}

export interface PLManualActual {
  metric_key: string;
  timeframe: PLTimeframe;
  value: number | null;
  updated_at: string;
}

interface GreeneKingPnlBenchmark {
  id: string;
  benchmark_key: string;
  pub_code: string;
  pub_name: string;
  proposal_id: string | null;
  assessment_date: string;
  report_date: string;
  agreement_type: string | null;
  agreement_reason: string | null;
  tie_details: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface GreeneKingPnlBenchmarkRow {
  id: string;
  benchmark_id: string;
  section: 'sales' | 'income' | 'expenses' | 'profit' | 'adjustments' | 'rent';
  metric_key: string;
  label: string;
  row_order: number;
  annual_amount: number | null;
  gross_profit: number | null;
  gross_profit_percent: number | null;
  sales_mix_percent: number | null;
  percent_of_sales: number | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

interface PnlSalesImport {
  id: string;
  site_id: string;
  sale_date: string;
  source: string;
  source_section: string;
  drinks_sales: number;
  food_sales: number;
  other_sales: number;
  total_sales: number;
  created_at: string;
  updated_at: string;
}

export interface Customer {
  id: string;
  first_name: string;
  last_name: string | null;
  internal_notes?: string | null;
  mobile_number: string;
  email?: string | null;
  created_at: string;
  sms_opt_in?: boolean | null;
  sms_status?: string | null;
  sms_opt_in_at?: string | null;
  sms_opted_out_at?: string | null;
  sms_opt_in_source?: string | null;
  marketing_sms_opt_in?: boolean | null;
  marketing_sms_opt_in_at?: string | null;
  marketing_sms_opted_out_at?: string | null;
  marketing_email_opt_in?: boolean | null;
  marketing_email_opt_in_at?: string | null;
  marketing_email_opted_out_at?: string | null;
  sms_delivery_failures?: number | null;
  last_sms_failure_reason?: string | null;
  last_successful_sms_at?: string | null;
  sms_deactivated_at?: string | null;
  sms_deactivation_reason?: string | null;
  whatsapp_opt_in?: boolean | null;
  whatsapp_opt_in_source?: string | null;
  marketing_whatsapp_opt_in?: boolean | null;
  marketing_whatsapp_opt_in_at?: string | null;
  marketing_whatsapp_opted_out_at?: string | null;
  whatsapp_status?: string | null;
  whatsapp_opt_in_at?: string | null;
  whatsapp_opted_out_at?: string | null;
  whatsapp_delivery_failures?: number | null;
  last_whatsapp_failure_reason?: string | null;
  last_successful_whatsapp_at?: string | null;
  whatsapp_deactivated_at?: string | null;
  whatsapp_deactivation_reason?: string | null;
  last_whatsapp_inbound_at?: string | null;
  messaging_status?: string | null;
  last_successful_delivery?: string | null;
  consecutive_failures?: number | null;
  total_failures_30d?: number | null;
  last_failure_type?: string | null;
}

interface Booking {
  id: string;
  customer_id: string;
  event_id: string;
  seats: number | null;
  is_reminder_only: boolean;
  notes: string | null;
  created_at: string;
  // Join fields
  customer?: Customer;
  event?: Event;
}

interface BookingReminder {
  id: string;
  booking_id: string;
  reminder_type: '24_hour' | '7_day' | '1_hour' | '12_hour' | 'custom';
  sent_at: string;
  message_id: string | null;
  created_at: string;
}

export interface Employee {
  employee_id: string; // UUID
  first_name: string | null; // NULL for Onboarding employees
  last_name: string | null; // NULL for Onboarding employees
  // What the team actually calls this person. Shown on every internal screen via
  // src/lib/employees/display-name.ts; first_name/last_name stay the legal name
  // for contracts, payroll and right-to-work records. Unique (case-insensitive)
  // among Active employees, enforced by employees_preferred_name_active_unique.
  preferred_name?: string | null;
  date_of_birth?: string | null; // Date
  guardian_name?: string | null;
  guardian_email?: string | null;
  address?: string | null;
  post_code?: string | null;
  phone_number?: string | null;
  mobile_number?: string | null;
  email_address: string;
  job_title: string | null; // NULL for Onboarding employees
  employment_start_date: string | null; // NULL for Onboarding employees
  employment_end_date?: string | null; // Date
  separation_shift_policy?: 'work_remaining' | 'release_remaining' | null;
  separation_started_at?: string | null; // Timestamp
  first_shift_date?: string | null; // Date
  status: string; // 'Onboarding' | 'Active' | 'Started Separation' | 'Former'
  uniform_preference?: string | null;
  keyholder_status?: boolean | null;
  auth_user_id?: string | null; // Linked Supabase auth user
  invited_at?: string | null; // Timestamp
  onboarding_completed_at?: string | null; // Timestamp
  created_at: string; // Timestamp
  updated_at: string; // Timestamp
}

interface EmployeeInviteToken {
  id: string; // UUID
  employee_id: string; // UUID
  email: string;
  invite_type: 'onboarding' | 'portal_access';
  token: string;
  expires_at: string; // Timestamp
  completed_at: string | null; // Timestamp
  day3_chase_sent_at: string | null; // Timestamp
  day6_chase_sent_at: string | null; // Timestamp
  created_at: string; // Timestamp
}

export interface EmployeeFinancialDetails {
  employee_id: string; // UUID, Primary Key, Foreign Key to Employee
  ni_number?: string | null;
  bank_account_number?: string | null;
  bank_sort_code?: string | null;
  bank_name?: string | null;
  payee_name?: string | null;
  branch_address?: string | null;
  created_at: string; // Timestamp
  updated_at: string; // Timestamp
}

export interface EmployeeHealthRecord {
  employee_id: string; // UUID, Primary Key, Foreign Key to Employee
  doctor_name?: string | null;
  doctor_address?: string | null;
  allergies?: string | null;
  has_allergies?: boolean | null;
  had_absence_over_2_weeks_last_3_years?: boolean | null;
  had_outpatient_treatment_over_3_months_last_3_years?: boolean | null;
  absence_or_treatment_details?: string | null;
  illness_history?: string | null;
  recent_treatment?: string | null;
  has_diabetes: boolean;
  has_epilepsy: boolean;
  has_skin_condition: boolean;
  has_depressive_illness: boolean;
  has_bowel_problems: boolean;
  has_ear_problems: boolean;
  is_registered_disabled: boolean;
  disability_reg_number?: string | null;
  disability_reg_expiry_date?: string | null; // Date
  disability_details?: string | null;
  /** The one open question on the current health form (11 December 2026). */
  work_safety_notes?: string | null;
  created_at: string; // Timestamp
  updated_at: string; // Timestamp
}

export interface EmployeeNote {
  note_id: string; // UUID
  employee_id: string; // UUID, Foreign Key to Employee
  note_text: string;
  created_at: string; // Timestamp
  created_by_user_id?: string | null; // UUID, Foreign Key to auth.users (optional)
}

export interface AttachmentCategory {
  category_id: string; // UUID
  category_name: string;
  email_on_upload: boolean;
  created_at: string; // Timestamp
  updated_at: string; // Timestamp
}

export interface EmployeeAttachment {
  attachment_id: string; // UUID
  employee_id: string; // UUID, Foreign Key to Employee
  category_id: string; // UUID, Foreign Key to AttachmentCategory
  file_name: string;
  storage_path: string;
  mime_type: string;
  file_size_bytes: number; // Supabase uses bigint, but we use number for files up to ~9PB (Number.MAX_SAFE_INTEGER)
  description?: string | null;
  uploaded_at: string; // Timestamp
}

export interface EmployeeEmergencyContact {
  id: string; // UUID
  employee_id: string; // UUID, Foreign Key to Employee
  name: string;
  relationship?: string | null;
  address?: string | null;
  phone_number?: string | null;
  mobile_number?: string | null;
  priority?: 'Primary' | 'Secondary' | 'Other' | null;
  created_at: string; // Timestamp
}

type EmployeeRightToWorkDocumentType =
  | 'Passport'
  | 'Biometric Residence Permit'
  | 'Share Code'
  | 'Other'
  | 'List A'
  | 'List B'
  | (string & {});

export interface EmployeeRightToWork {
  employee_id: string; // UUID, Primary Key, Foreign Key to Employee
  document_type: EmployeeRightToWorkDocumentType;
  check_method?: 'manual' | 'online' | 'digital' | null;
  document_reference?: string | null;
  document_details?: string | null;
  verification_date: string; // Date
  document_expiry_date?: string | null; // Date
  follow_up_date?: string | null; // Date
  verified_by_user_id?: string | null; // UUID
  photo_storage_path?: string | null;
  created_at: string; // Timestamp
  updated_at: string; // Timestamp
}

interface EmployeeOnboardingChecklist {
  employee_id: string; // UUID, Primary Key, Foreign Key to Employee
  wheniwork_invite_sent?: boolean | null;
  wheniwork_invite_date?: string | null; // Date
  private_whatsapp_added?: boolean | null;
  private_whatsapp_date?: string | null; // Date
  team_whatsapp_added?: boolean | null;
  team_whatsapp_date?: string | null; // Date
  till_system_setup?: boolean | null;
  till_system_date?: string | null; // Date
  training_flow_setup?: boolean | null;
  training_flow_date?: string | null; // Date
  employment_agreement_drafted?: boolean | null;
  employment_agreement_date?: string | null; // Date
  employee_agreement_accepted?: boolean | null;
  employee_agreement_accepted_date?: string | null; // Timestamp
  created_at: string; // Timestamp
  updated_at: string; // Timestamp
}

interface Message {
  id: string;
  customer_id: string;
  direction: 'inbound' | 'outbound';
  message_sid: string;
  body: string;
  status: string;
  created_at: string;
  updated_at: string;
  twilio_message_sid: string | null;
  twilio_status: string | null;
  error_code: string | null;
  error_message: string | null;
  price: number | null;
  price_unit: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  failed_at: string | null;
  from_number?: string | null;
  to_number?: string | null;
  message_type?: string | null;
  read_at?: string | null;
  segments?: number;
  cost_usd?: number;
}

interface MessageDeliveryStatus {
  id: string;
  message_id: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  raw_webhook_data: Record<string, unknown>;
}

interface WebhookLog {
  id: string;
  webhook_type: string;
  status: string;
  headers: Record<string, unknown> | null;
  body: string | null;
  params: Record<string, unknown> | null;
  error_message: string | null;
  error_details: Record<string, unknown> | null;
  processed_at: string;
  message_sid: string | null;
  from_number: string | null;
  to_number: string | null;
  message_body: string | null;
  customer_id: string | null;
  message_id: string | null;
}

export interface AuditLog {
  id: string;
  created_at: string;
  user_id?: string | null;
  user_email?: string | null;
  operation_type: string;
  resource_type: string;
  resource_id?: string | null;
  operation_status: 'success' | 'failure';
  ip_address?: string | null;
  user_agent?: string | null;
  old_values?: Record<string, unknown> | null;
  new_values?: Record<string, unknown> | null;
  error_message?: string | null;
  additional_info?: Record<string, unknown> | null;
}

interface MessageTemplate {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  description?: string | null;
  template_type?: string | null;
  content: string;
  variables: string[] | null;
  is_default?: boolean;
  is_active: boolean;
  created_by?: string | null;
  character_count?: number;
  estimated_segments?: number;
  send_timing?: string | null;
  custom_timing_hours?: number | null;
}

interface EventMessageTemplate {
  id: string;
  event_id: string;
  template_type: string;
  custom_content: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface Role {
  id: string;
  name: string;
  description: string | null;
  is_system_role: boolean;
  created_at: string;
  updated_at: string;
}

interface UserRole {
  id: string;
  user_id: string;
  role_id: string;
  created_at: string;
}

interface CustomerCategoryStats {
  customer_id: string;
  category_id: string;
  booking_badge: number;
  total_spent: number;
  last_booking_date: string;
  created_at: string;
  updated_at: string;
}

interface EventCategory {
  id: string;
  name: string;
  color: string;
  description?: string | null;
  created_at: string;
  updated_at: string;
}

interface Profile {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  avatar_url?: string | null;
  created_at: string;
  updated_at: string;
}

export type Database = Omit<GeneratedDatabase, 'public'> & {
  public: Omit<GeneratedDatabase['public'], 'Tables' | 'Functions'> & {
    Tables: GeneratedDatabase['public']['Tables'] & RecruitmentDatabaseExtension['public']['Tables'];
    Functions: GeneratedDatabase['public']['Functions'] & RecruitmentDatabaseExtension['public']['Functions'];
  };
};

type HiringJobStatus = 'draft' | 'open' | 'closed' | 'archived' | 'expired';
type HiringApplicationStage = 'new' | 'screening' | 'screened' | 'in_conversation' | 'interview_scheduled' | 'interviewed' | 'offer' | 'hired' | 'rejected' | 'withdrawn';
type HiringCandidateSource = 'website' | 'indeed' | 'linkedin' | 'referral' | 'walk_in' | 'agency' | 'other';
type HiringApplicationOutcomeStatus = 'hired' | 'rejected' | 'withdrawn' | 'offer_declined' | 'no_show';
type HiringApplicationOutcomeCategory = 'experience' | 'skills' | 'availability' | 'right_to_work' | 'culture_fit' | 'communication' | 'compensation' | 'role_closed' | 'other';
type HiringMessageDirection = 'outbound' | 'inbound';
type HiringMessageStatus = 'draft' | 'sent' | 'failed' | 'cancelled';
type HiringInterviewAttendeeRole = 'candidate' | 'interviewer' | 'observer';

interface HiringJobTemplate {
  id: string;
  title: string;
  description: string | null;
  prerequisites: any;
  screening_config: any;
  screening_questions: any;
  interview_questions: any;
  screening_rubric: any;
  email_templates: any;
  message_templates: any;
  compliance_lines: any;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
}

interface HiringJob {
  id: string;
  slug: string | null;
  title: string;
  status: HiringJobStatus;
  location: string | null;
  employment_type: string | null;
  salary_range: string | null;
  description: string | null;
  requirements: any;
  prerequisites: any;
  screening_questions: any;
  interview_questions: any;
  screening_rubric: any;
  message_templates: any;
  compliance_lines: any;
  posting_date?: string | null;
  closing_date?: string | null;
  template_id?: string | null;
  created_at: string;
  updated_at: string;
  created_by?: string | null;
}

interface HiringCandidate {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  secondary_emails: string[];
  phone?: string | null;
  location?: string | null;
  resume_url?: string | null;
  parsed_data: any;
  parsing_status?: string | null;
  parsing_error?: string | null;
  parsing_updated_at?: string | null;
  resume_text?: string | null;
  search_vector?: any;
  current_profile_version_id?: string | null;
  anonymized_at?: string | null;
  retention_exempt: boolean;
  created_at: string;
  updated_at: string;
}

interface HiringApplication {
  id: string;
  job_id: string;
  candidate_id: string;
  stage: HiringApplicationStage;
  source: HiringCandidateSource;
  ai_score?: number | null;
  ai_recommendation?: string | null;
  ai_score_raw?: number | null;
  ai_recommendation_raw?: string | null;
  ai_confidence?: number | null;
  ai_screening_result: any;
  screening_status?: string | null;
  screening_error?: string | null;
  latest_screening_run_id?: string | null;
  screening_updated_at?: string | null;
  screener_answers: any;
  interview_date?: string | null;
  outcome_status?: HiringApplicationOutcomeStatus | null;
  outcome_reason_category?: HiringApplicationOutcomeCategory | null;
  outcome_reason?: string | null;
  outcome_notes?: string | null;
  outcome_recorded_at?: string | null;
  outcome_recorded_by?: string | null;
  outcome_reviewed_at?: string | null;
  outcome_reviewed_by?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringNote {
  id: string;
  entity_type: 'candidate' | 'application';
  entity_id: string;
  content: string;
  author_id: string;
  is_private: boolean;
  created_at: string;
  updated_at: string;
}

interface HiringCandidateDocument {
  id: string;
  candidate_id: string;
  storage_path: string;
  file_name: string;
  mime_type?: string | null;
  file_size_bytes?: number | null;
  source?: string | null;
  uploaded_by?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringCandidateProfileVersion {
  id: string;
  candidate_id: string;
  document_id?: string | null;
  version_number: number;
  parsed_data: any;
  diff_summary?: string | null;
  diff_data: any;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringCandidateEvent {
  id: string;
  candidate_id: string;
  application_id?: string | null;
  job_id?: string | null;
  event_type: string;
  source?: string | null;
  metadata: any;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringApplicationMessage {
  id: string;
  application_id: string;
  candidate_id: string;
  channel: string;
  direction: HiringMessageDirection;
  status: HiringMessageStatus;
  subject?: string | null;
  body?: string | null;
  template_key?: string | null;
  sent_via?: string | null;
  sent_at?: string | null;
  sent_by?: string | null;
  external_reference?: string | null;
  error_message?: string | null;
  metadata: any;
  created_at: string;
  updated_at: string;
}

interface HiringOutreachMessage {
  id: string;
  job_id: string;
  candidate_id: string;
  channel: string;
  direction: HiringMessageDirection;
  status: HiringMessageStatus;
  subject?: string | null;
  body?: string | null;
  template_key?: string | null;
  sent_via?: string | null;
  sent_at?: string | null;
  sent_by?: string | null;
  external_reference?: string | null;
  error_message?: string | null;
  metadata: any;
  created_at: string;
  updated_at: string;
}

interface HiringApplicationOverride {
  id: string;
  application_id: string;
  override_type: string;
  previous_score?: number | null;
  new_score?: number | null;
  previous_recommendation?: string | null;
  new_recommendation?: string | null;
  reason?: string | null;
  metadata: any;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringScreeningRun {
  id: string;
  application_id: string;
  candidate_id: string;
  job_id: string;
  run_type: string;
  run_reason?: string | null;
  status: string;
  error_message?: string | null;
  model?: string | null;
  temperature?: number | null;
  prompt_version?: string | null;
  job_snapshot: any;
  candidate_snapshot: any;
  rubric_snapshot: any;
  screener_answers: any;
  result_raw: any;
  score_raw?: number | null;
  recommendation_raw?: string | null;
  score_calibrated?: number | null;
  recommendation_calibrated?: string | null;
  confidence?: number | null;
  evidence: any;
  strengths: any;
  concerns: any;
  experience_analysis?: string | null;
  draft_replies: any;
  usage: any;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringInterview {
  id: string;
  application_id: string;
  scheduled_at: string;
  end_at?: string | null;
  duration_minutes?: number | null;
  location?: string | null;
  calendar_event_id?: string | null;
  calendar_event_url?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

interface HiringInterviewAttendee {
  id: string;
  interview_id: string;
  role: HiringInterviewAttendeeRole;
  name?: string | null;
  email?: string | null;
  user_id?: string | null;
  created_at: string;
  updated_at: string;
}
