import { fetchAllRows } from '@/lib/supabase/paged-read';
import { readBookingPaymentLedger, readBookingPaymentLedgers } from '@/lib/private-bookings/payment-ledger';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getTodayIsoDate, toLocalIsoDate } from '@/lib/dateUtils';
import { londonCalendarDaysBetween } from '@/lib/private-bookings/hold-deadline';
import { logger } from '@/lib/logger';
import type {
  BookingStatus,
  PrivateBookingWithDetails,
  PrivateBookingAuditWithUser,
  PrivateBookingPayment,
} from '@/types/private-bookings';
import {
  toNumber,
  sanitizeBookingSearchTerm,
} from './types';
import { isBookingDateTbd } from '@/lib/private-bookings/tbd-detection';
import { buildPrivateBookingEmailTimeline, loadPrivateBookingEmails } from '@/lib/private-bookings/email-timeline';
import { isDepositAwaitingConfirmation } from '@/lib/private-bookings/deposit-confirmation';
import {
  contractProblem,
  depositStageReached,
  hireRoomProblems,
  isPaidButNotConfirmed,
  loadHireReadinessFacts,
  type HireReadinessFacts,
  type HireRoom,
} from './readiness';
import { attentionIdsSoonestFirst, loadListNextSteps, type ListNextSteps } from './next-step';

function normalizeDepositStatus(booking: {
  deposit_amount?: unknown
  deposit_paid_date?: unknown
  deposit_status?: unknown
}): 'Paid' | 'Required' | 'Not Required' {
  if (booking.deposit_paid_date) return 'Paid'
  return toNumber(booking.deposit_amount) > 0 ? 'Required' : 'Not Required'
}

/**
 * Which of the listed bookings have a deposit still to be confirmed (owner decision, 11 September
 * 2026), so the list can say so and nobody forgets them. The list reads a view that has no
 * confirmation column, so it comes from the table in one query. If that read fails (logged), no
 * booking is marked.
 */
async function loadDepositAwaitingConfirmation(
  supabase: Awaited<ReturnType<typeof createClient>>,
  bookings: Array<{ id: string; status?: string | null; deposit_amount?: unknown; deposit_paid_date?: string | null }>
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  if (bookings.length === 0) return result;

  const { data, error } = await supabase
    .from('private_bookings')
    .select('id, deposit_confirmed_at, deposit_waived')
    .in('id', bookings.map((booking) => booking.id));
  if (error) {
    logger.error('Could not read deposit confirmations for the private bookings list', {
      metadata: { code: error.code ?? null, message: error.message ?? null },
    });
    return result;
  }

  const rows = new Map(
    ((data ?? []) as Array<{ id: string; deposit_confirmed_at?: string | null; deposit_waived?: boolean | null }>).map((row) => [row.id, row])
  );
  for (const booking of bookings) {
    const row = rows.get(booking.id);
    if (!row) continue;
    result.set(
      booking.id,
      isDepositAwaitingConfirmation({
        status: booking.status,
        deposit_amount: booking.deposit_amount as number | string | null | undefined,
        deposit_paid_date: booking.deposit_paid_date,
        deposit_waived: row.deposit_waived,
        deposit_confirmed_at: row.deposit_confirmed_at,
      })
    );
  }
  return result;
}

/**
 * For each draft or confirmed hire on the page: its room problems, whether its deposit is paid
 * while it is still a draft, and where its contract is (reviews BK-005, BK-006 and BK-007). Read with the admin client because the
 * capacity override lives on the booking's audit trail; the caller has already checked that the
 * user may view private bookings. A read that fails is logged and leaves the field null, and the
 * booking page, which checks for itself, says so.
 */
async function loadHireAttention(
  bookings: Array<{ id: string; status?: string | null }>,
  preloaded?: { facts: Map<string, HireReadinessFacts>; rooms: HireRoom[] } | null
): Promise<Map<string, PrivateBookingWithDetails['hire_attention']>> {
  const result = new Map<string, PrivateBookingWithDetails['hire_attention']>();
  const live = bookings.filter((booking) => booking.status === 'draft' || booking.status === 'confirmed');
  if (live.length === 0) return result;
  try {
    // The list already read the facts for every live booking (next-step.ts). Only a booking it
    // did not cover, such as one older than its look-back, is read here.
    const facts = new Map<string, HireReadinessFacts>(preloaded?.facts ?? []);
    let rooms: HireRoom[] | undefined = preloaded?.rooms;
    const missing = live.filter((booking) => !facts.has(booking.id)).map((booking) => booking.id);
    if (missing.length > 0 || !rooms) {
      const loaded = await loadHireReadinessFacts(missing, { rooms });
      rooms = loaded.rooms;
      for (const [id, one] of loaded.facts) facts.set(id, one);
    }
    for (const booking of live) {
      const one = facts.get(booking.id);
      if (!one) continue;
      const contractMissing = contractProblem(one) !== null;
      result.set(booking.id, {
        roomProblems: hireRoomProblems(one, rooms ?? []).map((problem) => problem.code),
        paidNotConfirmed: isPaidButNotConfirmed(one),
        contract: one.contractAcceptedAt ? 'accepted' : contractMissing ? 'not_sent' : 'sent',
        contractNotSentAfterDeposit: contractMissing && depositStageReached(one),
      });
    }
  } catch (error) {
    logger.error('Could not check rooms for the private bookings list', {
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Booking queries
// ---------------------------------------------------------------------------

export async function getBookings(filters?: {
  status?: BookingStatus;
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  limit?: number;
  useAdmin?: boolean;
}): Promise<{ data: PrivateBookingWithDetails[]; count: number | null }> {
  const supabase = filters?.useAdmin ? createAdminClient() : await createClient();

  let query = supabase
    .from('private_bookings_with_details')
    .select(
      `
        id,
        customer_id,
        customer_name,
        customer_first_name,
        customer_last_name,
        customer_full_name,
        contact_phone,
        contact_email,
        event_date,
        start_time,
        setup_date,
        setup_time,
        end_time,
        end_time_next_day,
        guest_count,
        event_type,
        status,
        contract_version,
        created_at,
        updated_at,
        deposit_amount,
        deposit_paid_date,
        total_amount,
        balance_due_date,
        final_payment_date,
        final_payment_method,
        discount_type,
        discount_amount,
        discount_reason,
        internal_notes,
        customer_requests,
        calculated_total,
        vat_amount,
        gross_total,
        deposit_status,
        days_until_event
      `,
      { count: 'estimated' }
    )
    .order('event_date', { ascending: true, nullsFirst: true })
    .order('start_time', { ascending: true, nullsFirst: true });

  if (filters?.status) {
    query = query.eq('status', filters.status);
  }

  if (filters?.fromDate) {
    query = query.gte('event_date', filters.fromDate);
  }

  if (filters?.toDate) {
    query = query.lte('event_date', filters.toDate);
  }

  if (filters?.customerId) {
    query = query.eq('customer_id', filters.customerId);
  }

  if (filters?.limit) {
    query = query.limit(filters.limit);
  }

  const { data, error, count } = await query;

  if (error) {
    logger.error('Error fetching private bookings:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  const normalized = (data || []).map((booking) => ({
    ...booking,
    deposit_status: normalizeDepositStatus(booking),
  }))

  return { data: normalized as PrivateBookingWithDetails[], count };
}

/** A row's next step for the list, or null when it is not a live booking or could not be worked out. */
function nextStepOfRow(
  nextSteps: ListNextSteps | null,
  booking: { id: string; status?: string | null },
): PrivateBookingWithDetails['next_step'] {
  if (!nextSteps || (booking.status !== 'draft' && booking.status !== 'confirmed' && booking.status !== 'cancelled')) return null;
  const next = nextSteps.steps.get(booking.id);
  return next ? { key: next.key, headline: next.headline, waitingOn: next.waitingOn } : null;
}

export async function fetchPrivateBookings(options: {
  /** 'active' is a draft or confirmed booking: the list's default, so cancelled and completed hires stay out of the way. */
  status?: BookingStatus | 'active' | 'all';
  dateFilter?: 'all' | 'upcoming' | 'past';
  search?: string;
  page?: number;
  pageSize?: number;
  includeCancelled?: boolean;
  /**
   * Only the bookings whose next step is waiting on staff or a manager, soonest event first, across
   * every page. It replaces the status, date and cancelled filters (a hire to close out is past,
   * a hold to chase is upcoming); the search still applies.
   */
  needsAttention?: boolean;
}): Promise<{ data: PrivateBookingWithDetails[]; totalCount: number; attentionCount: number | null }> {
  const supabase = await createClient();
  const page = options.page && options.page > 0 ? options.page : 1;
  const pageSize = options.pageSize && options.pageSize > 0 ? options.pageSize : 20;
  const todayIso = toLocalIsoDate(new Date());
  const includeCancelled = options.includeCancelled !== false;

  const start = (page - 1) * pageSize;
  const end = start + pageSize - 1;

  // What every live booking needs next: one batched read of the bookings and one of their
  // readiness facts, however many bookings there are. It starts now and runs beside the page
  // query. A failure is logged and leaves the rows without a next step; only the "needs
  // attention" view cannot go on without it, and says so.
  const nextStepsPromise: Promise<ListNextSteps | null> = loadListNextSteps({ todayIso }).catch((error: unknown) => {
    logger.error('Could not work out the next step of the private bookings', {
      error: error instanceof Error ? error : new Error(String(error)),
    });
    return null;
  });
  const attention = options.needsAttention === true;
  let attentionIds: string[] | null = null;
  if (attention) {
    const loaded = await nextStepsPromise;
    if (!loaded) throw new Error('Could not work out which bookings need attention. Try again.');
    attentionIds = attentionIdsSoonestFirst(
      Array.from(loaded.steps, ([id, next]) => ({ id, eventDate: loaded.eventDates.get(id) ?? null, next })),
    );
    if (attentionIds.length === 0) return { data: [], totalCount: 0, attentionCount: 0 };
  }

  let query = supabase
    .from('private_bookings_with_details')
    .select(
      `
        id,
        customer_id,
        customer_name,
        customer_first_name,
        customer_last_name,
        customer_full_name,
        contact_phone,
        contact_email,
        event_date,
        start_time,
        setup_date,
        setup_time,
        end_time,
        end_time_next_day,
        guest_count,
        event_type,
        status,
        contract_version,
        created_at,
        updated_at,
        deposit_amount,
        deposit_paid_date,
        total_amount,
        balance_due_date,
        final_payment_date,
        final_payment_method,
        discount_type,
        discount_amount,
        discount_reason,
        internal_notes,
        customer_requests,
        calculated_total,
        vat_amount,
        gross_total,
        deposit_status,
        days_until_event,
        hold_expiry
      `,
      { count: 'exact' }
    );

  // Looking back (past dates, finished or cancelled hires, or every booking, which is also what a
  // search covers) the most recent come first. The active list and needs attention run soonest
  // first, with a date still to be set at the top.
  const newestFirst =
    !attentionIds &&
    (options.dateFilter === 'past' ||
      options.status === 'completed' ||
      options.status === 'cancelled' ||
      options.status === 'all');
  query = query
    .order('event_date', { ascending: !newestFirst, nullsFirst: !newestFirst })
    .order('start_time', { ascending: !newestFirst, nullsFirst: !newestFirst });

  if (attentionIds) {
    query = query.in('id', attentionIds);
  } else {
    if (options.status === 'active') {
      query = query.in('status', ['draft', 'confirmed']);
    } else if (options.status && options.status !== 'all') {
      query = query.eq('status', options.status);
    }

    if (options.dateFilter === 'upcoming') {
      query = query.gte('event_date', todayIso);
      if (!includeCancelled && (!options.status || options.status === 'all')) {
        query = query.neq('status', 'cancelled');
      }
    } else if (options.dateFilter === 'past') {
      query = query.lt('event_date', todayIso);
    }
  }

  const searchTerm = options.search?.trim();
  if (searchTerm) {
    const sanitizedSearch = sanitizeBookingSearchTerm(searchTerm);
    if (sanitizedSearch.length > 0) {
      const pattern = `%${sanitizedSearch}%`;

      query = query.or(
        [
          `customer_name.ilike.${pattern}`,
          `customer_first_name.ilike.${pattern}`,
          `customer_last_name.ilike.${pattern}`,
          `customer_full_name.ilike.${pattern}`,
          `contact_phone.ilike.${pattern}`,
          `contact_email.ilike.${pattern}`,
          `event_type.ilike.${pattern}`,
        ].join(',')
      );
    }
  }

  const { data, error, count } = await query.range(start, end);

  if (error) {
    logger.error('Error fetching private bookings:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  const totalCount = typeof count === 'number' ? count : (data?.length ?? 0);

  const bookingIds = (data || []).map((booking) => booking.id).filter(Boolean);
  const nextSteps = await nextStepsPromise;
  // The follow-up reads are independent, so they run together rather than one after another.
  // hold_expiry comes from the view itself, so the separate private_bookings read for it is gone.
  // The readiness facts were read once for every live booking above, so the rows reuse them.
  const [ledgers, awaitingDepositById, hireAttentionById] = await Promise.all([
    readBookingPaymentLedgers(bookingIds),
    loadDepositAwaitingConfirmation(supabase, data || []),
    loadHireAttention(data || [], nextSteps),
  ]);

  const enriched = (data || []).map((booking) => {
    // Customer-payable total is VAT-inclusive (stored prices are net)
    const bookingTotal = toNumber(booking.gross_total ?? booking.calculated_total ?? booking.total_amount);
    const ledger = ledgers.get(booking.id);
    const paymentSum = ledger?.eventPaidTotal ?? 0;
    // A broken invoice link makes this row's balance unknowable; the row shows the problem and
    // the rest of the list loads as normal.
    const ledgerError = ledger?.linkError ?? null;
    const balanceRemaining = ledgerError
      ? undefined
      : ledger?.originalInvoiceId ? ledger.invoiceBalanceTotal : Math.max(0, bookingTotal - paymentSum);
    return {
      ...booking,
      payment_ledger_error: ledgerError,
      hold_expiry: booking.hold_expiry ?? undefined,
      is_date_tbd: isBookingDateTbd(booking),
      balance_remaining: balanceRemaining,
      deposit_status: normalizeDepositStatus(booking),
      deposit_awaiting_confirmation: awaitingDepositById.get(booking.id) === true,
      hire_attention: hireAttentionById.get(booking.id) ?? null,
      next_step: nextStepOfRow(nextSteps, booking),
    };
  });

  const attentionCount = nextSteps
    ? attentionIdsSoonestFirst(
        Array.from(nextSteps.steps, ([id, next]) => ({ id, eventDate: nextSteps.eventDates.get(id) ?? null, next })),
      ).length
    : null;

  return { data: enriched as PrivateBookingWithDetails[], totalCount, attentionCount };
}

export async function fetchPrivateBookingsForCalendar(): Promise<{ data: PrivateBookingWithDetails[] }> {
  const supabase = await createClient();

  // Reads the table, not private_bookings_with_details: the calendar needs no computed money
  // column, and the view runs several money functions per row. The view is security_invoker, so
  // RLS on private_bookings decides the rows either way.
  //
  // Every booking, past as well as future. This used to start at today, so the private-bookings
  // calendar ("every booking, month by month") showed nothing in any past month: a hire left
  // the calendar the day after it happened. Paged, because Supabase stops at 1,000 rows without
  // saying so.
  let data: PrivateBookingWithDetails[];
  try {
    data = await fetchAllRows<PrivateBookingWithDetails>(
      (from, to) =>
        supabase
          .from('private_bookings')
          .select(
            `
              id,
              customer_name,
              customer_first_name,
              customer_last_name,
              event_date,
              start_time,
              end_time,
              end_time_next_day,
              status,
              contract_version,
              created_at,
              updated_at,
              event_type,
              guest_count,
              internal_notes
            `
          )
          .order('event_date', { ascending: true, nullsFirst: true })
          .order('start_time', { ascending: true, nullsFirst: true })
          .order('id', { ascending: true })
          .range(from, to) as unknown as PromiseLike<{ data: PrivateBookingWithDetails[] | null; error: { message: string } | null }>,
      { label: 'private bookings calendar' },
    );
  } catch (error) {
    logger.error('Error fetching bookings for calendar:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error instanceof Error ? error.message : 'An error occurred');
  }

  return { data };
}

/** How many history entries the booking page shows before "Show full history". */
export const BOOKING_DETAIL_HISTORY_LIMIT = 50;

/**
 * One booking with what its page shows. The page's other reads (payments ledger, emails) run
 * alongside the main query. The history is the newest BOOKING_DETAIL_HISTORY_LIMIT entries unless
 * `fullHistory` is set; `audit_trail_has_more` says when older ones were left out. The booking's
 * texts are not read here: the Messages page reads them.
 */
export async function getBookingById(
  id: string,
  options: { fullHistory?: boolean } = {}
): Promise<PrivateBookingWithDetails> {
  const supabase = await createClient();
  const historyLimit = options.fullHistory ? null : BOOKING_DETAIL_HISTORY_LIMIT;

  let bookingQuery = supabase
    .from('private_bookings')
    .select(`
      *,
      customer:customers(id, first_name, last_name, email, phone:mobile_number),
      items:private_booking_items(
        *,
        space:venue_spaces(id, name),
        package:catering_packages(id, name, pricing_model),
        vendor:vendors(id, name, service_type)
      ),
      payments:private_booking_payments(*),
      audits:private_booking_audit(
        id,
        booking_id,
        action,
        field_name,
        old_value,
        new_value,
        metadata,
        performed_by,
        performed_at,
        performed_by_profile:profiles!private_booking_audit_performed_by_profile_fkey(
          id,
          full_name,
          email
        )
      )
    `)
    .order('display_order', { ascending: true, foreignTable: 'private_booking_items' })
    .order('created_at', { ascending: true, foreignTable: 'private_booking_payments' })
    .order('performed_at', { ascending: false, foreignTable: 'private_booking_audit' });
  if (historyLimit !== null) {
    // One more than shown, so the page knows there is older history.
    bookingQuery = bookingQuery.limit(historyLimit + 1, { foreignTable: 'private_booking_audit' });
  }

  // Started together; the booking's own errors are still reported first.
  const ledgerPromise = readBookingPaymentLedger(id);
  ledgerPromise.catch(() => undefined);
  const emailsPromise = loadPrivateBookingEmails(id, historyLimit === null ? 500 : historyLimit);

  const { data, error } = await bookingQuery.eq('id', id).maybeSingle();

  if (error) {
    logger.error('Error fetching private booking:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  if (!data) {
    throw new Error('Booking not found');
  }

  const {
    audits: auditsData,
    payments: paymentsData,
    ...bookingCore
  } = data as typeof data & {
    audits?: PrivateBookingAuditWithUser[];
    payments?: PrivateBookingPayment[];
  };

  // BK-188: the room a website enquiry asked for, by name. Read on its own rather than embedded,
  // so the booking's other reads of venue_spaces never meet a second foreign key.
  const requestedSpaceId = (bookingCore as { requested_space_id?: string | null }).requested_space_id;
  const requestedSpacePromise: Promise<string | null> = requestedSpaceId
    ? Promise.resolve(
        supabase
          .from('venue_spaces')
          .select('id, name')
          .eq('id', requestedSpaceId)
          .maybeSingle()
      ).then(({ data: requestedSpace }) => (requestedSpace?.name as string | null | undefined) ?? null)
    : Promise.resolve(null);

  const [ledger, emails, requestedSpaceName] = await Promise.all([
    ledgerPromise,
    emailsPromise,
    requestedSpacePromise,
  ]);
  const items = bookingCore.items ?? [];

   
  const calculatedTotal = items?.reduce((sum: number, item: any) => sum + toNumber(item.line_total), 0) || 0;

  // London calendar days (BK-211). The old elapsed-time sum against a UTC midnight read 1
  // instead of 0 between 00:00 and 01:00 in summer time.
  const daysUntilEvent =
    (data.event_date ? londonCalendarDaysBetween(getTodayIsoDate(), String(data.event_date).slice(0, 10)) : null) ??
    undefined;

  const depositStatus = data.deposit_paid_date
    ? 'Paid'
    : toNumber(data.deposit_amount) > 0
      ? 'Required'
      : 'Not Required';

  let audits = (auditsData ?? []) as PrivateBookingAuditWithUser[];
  let historyHasMore = false;
  if (historyLimit !== null && audits.length > historyLimit) {
    audits = audits.slice(0, historyLimit);
    historyHasMore = true;
  }
  let auditTrail = [...audits, ...buildPrivateBookingEmailTimeline(id, emails.rows, audits)].sort(
    (a, b) => new Date(b.performed_at).getTime() - new Date(a.performed_at).getTime()
  );
  if (historyLimit !== null && auditTrail.length > historyLimit) {
    auditTrail = auditTrail.slice(0, historyLimit);
    historyHasMore = true;
  }

  const bookingWithDetails: PrivateBookingWithDetails = {
    ...(bookingCore as PrivateBookingWithDetails),
    requested_space_name: requestedSpaceName,
    items,
    calculated_total: calculatedTotal,
    deposit_status: depositStatus,
    days_until_event: daysUntilEvent,
    audit_trail: auditTrail,
    audit_trail_has_more: historyHasMore,
    payments: ledger.payments,
    applied_deposit_amount: ledger.appliedDepositAmount,
    supplementary_charges_total: ledger.supplementaryChargesTotal,
    invoice_balance_total: ledger.invoiceBalanceTotal,
    invoice_credits_total: ledger.creditsTotal
  };

  return bookingWithDetails;
}

export async function getBookingByIdForEdit(id: string): Promise<PrivateBookingWithDetails> {
  const supabase = await createClient();

  const { data, error } = await supabase
    .from('private_bookings')
    .select(
      `
        *,
        customer:customers(id, first_name, last_name, email, phone:mobile_number)
      `
    )
    .eq('id', id)
    .maybeSingle();

  if (error) {
    logger.error('Error fetching private booking for edit:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  if (!data) {
    throw new Error('Booking not found');
  }

  return data as PrivateBookingWithDetails;
}

export async function getBookingByIdForMessages(id: string): Promise<PrivateBookingWithDetails & { sms_queue: any[] }> {
  const supabase = await createClient();

  const { data: booking, error: bookingError } = await supabase
    .from('private_bookings_with_details')
    .select(
      `
        id,
        customer_id,
        customer_name,
        customer_first_name,
        customer_last_name,
        customer_full_name,
        contact_phone,
        contact_email,
        event_date,
        start_time,
        setup_date,
        setup_time,
        end_time,
        end_time_next_day,
        guest_count,
        event_type,
        status,
        deposit_amount,
        deposit_paid_date,
        total_amount,
        balance_due_date,
        final_payment_date,
        final_payment_method,
        discount_type,
        discount_amount,
        discount_reason,
        internal_notes,
        calculated_total,
        vat_amount,
        gross_total,
        days_until_event,
        deposit_status
      `
    )
    .eq('id', id)
    .maybeSingle();

  if (bookingError) {
    logger.error('Error fetching private booking for messages:', { error: bookingError instanceof Error ? bookingError : new Error(String(bookingError)) });
    throw new Error(bookingError.message || 'An error occurred');
  }

  if (!booking) {
    throw new Error('Booking not found');
  }

  const { data: smsQueue, error: smsError } = await supabase
    .from('private_booking_sms_queue')
    .select('*')
    .eq('booking_id', id)
    .order('created_at', { ascending: false });

  if (smsError) {
    logger.error('Error fetching private booking SMS queue:', { error: smsError instanceof Error ? smsError : new Error(String(smsError)) });
    throw new Error(smsError.message || 'Failed to fetch booking messages');
  }

  const ledger = await readBookingPaymentLedger(id);
  const bookingTotal = toNumber(booking.gross_total ?? booking.calculated_total ?? booking.total_amount);

  return {
    ...(booking as PrivateBookingWithDetails),
    deposit_status: normalizeDepositStatus(booking),
    balance_remaining: ledger.originalInvoiceId ? ledger.invoiceBalanceTotal : Math.max(0, bookingTotal - ledger.eventPaidTotal),
    sms_queue: smsQueue ?? [],
  };
}

// ---------------------------------------------------------------------------
// Reference data queries (venue spaces, catering packages, vendors)
// ---------------------------------------------------------------------------

 
export async function getVenueSpaces(activeOnly = true, useAdmin = false): Promise<any[]> {
  const supabase = useAdmin ? createAdminClient() : await createClient();

  let query = supabase
    .from('venue_spaces')
    .select('*')
    .order('display_order', { ascending: true });

  if (activeOnly) {
    query = query.eq('active', true);
  }

  const { data, error } = await query;

  if (error) {
    logger.error('Error fetching venue spaces:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  return data;
}

 
export async function getVenueSpacesForManagement(): Promise<any[]> {
  return getVenueSpaces(false);
}

 
export async function getCateringPackages(activeOnly = true, useAdmin = false): Promise<any[]> {
  const supabase = useAdmin ? createAdminClient() : await createClient();

  let query = supabase
    .from('catering_packages')
    .select('*')
    .order('display_order', { ascending: true });

  if (activeOnly) {
    query = query.eq('active', true);
  }

  const { data, error } = await query;

  if (error) {
    logger.error('Error fetching catering packages:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  return data;
}

 
export async function getCateringPackagesForManagement(): Promise<any[]> {
  return getCateringPackages(false);
}

 
export async function getVendors(serviceType?: string, activeOnly = true, useAdmin = false): Promise<any[]> {
  const supabase = useAdmin ? createAdminClient() : await createClient();

  let query = supabase
    .from('vendors')
    .select('*')
    .order('preferred', { ascending: false })
    .order('name', { ascending: true });

  if (activeOnly) {
    query = query.eq('active', true);
  }

  if (serviceType) {
    query = query.eq('service_type', serviceType);
  }

  const { data, error } = await query;

  if (error) {
    logger.error('Error fetching vendors:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'An error occurred');
  }

  // Note: Normalization of rates happens here or in UI, keeping raw data here for now unless strictly needed
  return data;
}

 
export async function getVendorsForManagement(): Promise<any[]> {
  return getVendors(undefined, false);
}

 
export async function getVendorRate(vendorId: string): Promise<any> {
  const supabase = await createClient();

  // vendors has no typical_rate_normalized column: the action works it out from typical_rate.
  const { data, error } = await supabase
    .from('vendors')
    .select('id, name, service_type, typical_rate')
    .eq('id', vendorId)
    .maybeSingle();

  if (error) {
    logger.error('Error fetching vendor rate:', { error: error instanceof Error ? error : new Error(String(error)) });
    throw new Error(error.message || 'Failed to fetch vendor rate');
  }

  return data;
}
