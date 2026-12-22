import 'server-only'

import { cache } from 'react'
import { unstable_cache } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadDayLoads } from '@/services/day-load'
import { PrivateBookingService } from '@/services/private-bookings'
import { getLocalIsoDateDaysAhead, getTodayIsoDate, parseLondonDateTimeLocal } from '@/lib/dateUtils'
import { displayName } from '@/lib/employees/display-name'
import { DEFAULT_CALENDAR_NOTE_COLOUR } from '@/lib/rota/shift-template-colours'
import { readSpecialHours } from '@/lib/calendar/datasets'
import {
  buildPrivateBookingBalanceDueSummaries,
  type DashboardPrivateBookingBalanceDueSummary as PrivateBookingBalanceDueSummary,
} from './private-booking-balances'
import { loadCashingUpFigures } from './cashing-up-figures'

// Only what the dashboard renders. The calendar reads its own month through
// getVenueCalendarMonth, so nothing here feeds it.
type EventSummary = {
  id: string
  name: string
  date: string | null
  time: string | null
  capacity: number | null
  bookedSeatsCount: number
}

type CalendarNoteSummary = {
  id: string
  note_date: string
  end_date: string
  title: string
}

type SpecialHoursSummary = {
  id: string
  date: string
  opens: string | null
  closes: string | null
  is_closed: boolean
  is_kitchen_closed: boolean
  note: string | null
}

type EventsSnapshot = {
  permitted: boolean
  today: EventSummary[]
  upcoming: EventSummary[]
  calendarNotes: CalendarNoteSummary[]
  specialHours: SpecialHoursSummary[]
  error?: string
}

type CustomersSnapshot = {
  permitted: boolean
  newThisMonth: number
  error?: string
}

type MessagesSnapshot = {
  permitted: boolean
  unread: number
  error?: string
}

type PrivateBookingSummary = {
  id: string
  customer_name: string | null
  event_date: string | null
  start_time: string | null
  status: string | null
  hold_expiry: string | null
}

type PrivateBookingsSnapshot = {
  permitted: boolean
  upcoming: PrivateBookingSummary[]
  /** Unsettled balances due today to 14 days ahead, the window the page counts. */
  balanceDueDates: PrivateBookingBalanceDueSummary[]
  /**
   * The private hire to-do counts (BK-062, BK-064, BK-065, BK-131). Optional: a snapshot cached
   * before this field existed has none, and the page reads it as nothing to do.
   */
  toDo?: { refundsOwed: number; depositsDueBack: number; depositsOverdue: number; hiresToClose: number; textsAwaitingApproval: number }
  error?: string
}

type DashboardParkingBookingSummary = {
  id: string
  customer_first_name: string | null
  customer_last_name: string | null
  vehicle_registration: string | null
  start_at: string | null
  payment_status: string | null
}

type ParkingSnapshot = {
  permitted: boolean
  upcoming: DashboardParkingBookingSummary[]
  pendingPayments: number
  error?: string
}

type InvoiceVendor = {
  name: string | null
}

type InvoiceSummary = {
  id: string
  invoice_number: string | null
  total_amount: number | null
  status: string | null
  due_date: string | null
  vendor: InvoiceVendor[] | InvoiceVendor | null
}

type InvoicesSnapshot = {
  permitted: boolean
  overdueCount: number
  overdue: InvoiceSummary[]
  dueToday: InvoiceSummary[]
  error?: string
}

type ReceiptsSnapshot = {
  permitted: boolean
  needsAttention: number
  error?: string
}

type CashingUpDailySession = {
  date: string
  amount: number
  target: number
}

type CashingUpSnapshot = {
  permitted: boolean
  thisWeekTotal: number
  thisWeekTarget: number
  lastWeekTotal: number
  lastYearTotal: number
  sessionsSubmittedCount: number
  completedThrough: string | null
  dailySessions: CashingUpDailySession[]
  error?: string
}

type TableBookingsSnapshot = {
  permitted: boolean
  todayTotal: number
  /** Diners plus event tickets, counted as every screen counts them (BK-075). */
  todayCovers: number
  /**
   * Guests at private hires holding their rooms today, shown beside the covers. Optional because
   * a snapshot cached before it existed has none.
   */
  todayPrivateHireGuests?: number
  error?: string
}

type SystemHealthSnapshot = {
  permitted: boolean
  smsFailures24h: number
  failedCronJobs24h: number
  error?: string
}

type RotaTodaySnapshot = {
  permitted: boolean
  staffOnRota: string[]
  error?: string
}

export type DashboardSnapshot = {
  generatedAt: string
  events: EventsSnapshot
  customers: CustomersSnapshot
  messages: MessagesSnapshot
  privateBookings: PrivateBookingsSnapshot
  parking: ParkingSnapshot
  invoices: InvoicesSnapshot
  receipts: ReceiptsSnapshot
  cashingUp: CashingUpSnapshot
  tableBookings: TableBookingsSnapshot
  systemHealth: SystemHealthSnapshot
  rotaToday: RotaTodaySnapshot
}

type PermissionRecord = {
  module_name: string
  action: string
}

const VIEW_ACTIONS = new Set([
  'view',
  'manage',
  'edit',
  'create',
  'delete',
  'export',
  'send',
  'convert',
])

function hasModuleAccess(permissions: Map<string, Set<string>>, module: string) {
  const actions = permissions.get(module)
  if (!actions || actions.size === 0) {
    return false
  }

  for (const action of actions) {
    if (
      VIEW_ACTIONS.has(action) ||
      action.startsWith('view_') ||
      action.startsWith('manage')
    ) {
      return true
    }
  }

  return false
}

/** The first instant of the current London calendar month, as a UTC ISO string. */
function startOfLondonMonthIso(todayIso: string): string {
  const start = parseLondonDateTimeLocal(`${todayIso.slice(0, 7)}-01T00:00:00`)
  if (!start) throw new Error(`Invalid London date ${todayIso}`)
  return start.toISOString()
}

async function fetchDashboardSnapshotImpl(userId: string): Promise<DashboardSnapshot> {
    const supabase = await createAdminClient()
    // The user lookup and the permissions read are independent (both keyed on the id the caller
    // already resolved from the session), so run them together. The permissions are still only
    // used once the user lookup has succeeded.
    const [
      { data: userResult, error: userLookupError },
      { data: permissionsData, error: permissionsError },
    ] = await Promise.all([
      supabase.auth.admin.getUserById(userId),
      supabase.rpc('get_user_permissions', { p_user_id: userId }),
    ])

    const user = userResult?.user ?? null

    if (userLookupError || !user) {
      throw new Error('Not authenticated')
    }

    // Every date here is a London calendar date (dateUtils), never the server's own clock.
    const todayIso = getTodayIsoDate()
    const calendarNotesHorizonIso = getLocalIsoDateDaysAhead(180)
    const balanceDueHorizonIso = getLocalIsoDateDaysAhead(14)
    const startOfThisMonth = startOfLondonMonthIso(todayIso)
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

    const permissionsMap = new Map<string, Set<string>>()
    if (!permissionsError && Array.isArray(permissionsData)) {
      for (const record of permissionsData as PermissionRecord[]) {
        const actions = permissionsMap.get(record.module_name) ?? new Set<string>()
        actions.add(record.action)
        permissionsMap.set(record.module_name, actions)
      }
    } else if (permissionsError) {
      console.error('Failed to load user permissions for dashboard snapshot:', permissionsError)
    }

    const events: EventsSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'events'),
      today: [],
      upcoming: [],
      calendarNotes: [],
      specialHours: [],
    }
    const canViewCalendarNotes = events.permitted || hasModuleAccess(permissionsMap, 'settings')
    // Exact action, not module-level access: this one guards money on screen.
    const canViewPrivateBookingPricing =
      (permissionsMap.get('private_bookings')?.has('view_pricing') ?? false) ||
      (permissionsMap.get('private_bookings')?.has('manage') ?? false)

    const customers: CustomersSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'customers'),
      newThisMonth: 0,
    }

    const messages: MessagesSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'messages'),
      unread: 0,
    }

    const privateBookings: PrivateBookingsSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'private_bookings'),
      upcoming: [],
      balanceDueDates: [],
    }

    const parking: ParkingSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'parking'),
      upcoming: [],
      pendingPayments: 0,
    }

    const invoices: InvoicesSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'invoices'),
      overdueCount: 0,
      overdue: [],
      dueToday: [],
    }

    const receipts: ReceiptsSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'receipts'),
      needsAttention: 0,
    }

    const cashingUp: CashingUpSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'cashing_up'),
      thisWeekTotal: 0,
      thisWeekTarget: 0,
      lastWeekTotal: 0,
      lastYearTotal: 0,
      sessionsSubmittedCount: 0,
      completedThrough: null,
      dailySessions: [],
    }

    const tableBookings: TableBookingsSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'table_bookings'),
      todayTotal: 0,
      todayCovers: 0,
    }

    const systemHealth: SystemHealthSnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'settings') || hasModuleAccess(permissionsMap, 'users'),
      smsFailures24h: 0,
      failedCronJobs24h: 0,
    }

    const rotaToday: RotaTodaySnapshot = {
      permitted: hasModuleAccess(permissionsMap, 'rota'),
      staffOnRota: [],
    }

    // Execute all permitted fetches in parallel
    await Promise.allSettled([
      cashingUp.permitted ? (async () => {
        try {
          // Site, then one parallel batch with a single 14-day sessions read (cashing-up-figures.ts).
          const figures = await loadCashingUpFigures(supabase, todayIso)
          if (!figures) return
          Object.assign(cashingUp, figures)
        } catch (error) {
          console.error('Failed to load cashing up metrics', error)
          cashingUp.error = 'Failed'
        }
      })() : Promise.resolve(),

      tableBookings.permitted ? (async () => {
        try {
          const [todayResult, dayLoads] = await Promise.all([
            supabase
              .from('table_bookings')
              .select('id', { count: 'exact', head: true })
              .not('status', 'in', '(cancelled,no_show)')
              .eq('booking_date', todayIso),
            // Today's covers and private-hire guests, as the FOH screen, calendar and rota count them.
            loadDayLoads(todayIso, todayIso, { db: supabase, withHours: false }),
          ])

          if (todayResult.error) throw todayResult.error

          tableBookings.todayTotal = todayResult.count ?? 0
          const todayLoad = dayLoads.get(todayIso)
          tableBookings.todayCovers = todayLoad?.covers ?? 0
          tableBookings.todayPrivateHireGuests = todayLoad?.privateHireGuests ?? 0
        } catch (error) {
          console.error('Failed to load dashboard table booking metrics:', error)
          tableBookings.error = 'Failed to load table booking metrics'
        }
      })() : Promise.resolve(),

      events.permitted ? (async () => {
        try {
          // Today's events and the next few: the page shows today's and the next five. Ordered by
          // date, so today's always come first inside the cap.
          const upcomingResult = await supabase
            .from('events')
            .select('id, name, date, time, capacity')
            .gte('date', todayIso)
            .order('date', { ascending: true })
            .order('time', { ascending: true })
            .range(0, 49)

          if (upcomingResult.error) throw upcomingResult.error

          // One grouped bookings query keyed on the upcoming event IDs, counting
          // the full "held seat" lifecycle (confirmed through completed).
          // Statuses that occupy a seat. Kept in step with
          // BOOKED_BOOKING_STATUSES in src/lib/events/stats.ts, which is what
          // /events counts with; the two surfaces must not disagree about the
          // same event. Reminder-only rows are excluded below for the same
          // reason: stats.ts excludes them and the dashboard used not to.
          const BOOKED_STATUSES = [
            'confirmed',
            'visited_waiting_for_review',
            'review_clicked',
            'completed',
          ]
          const summaryEventIds = (upcomingResult.data ?? []).map((event) => event.id as string)

          const bookedSeatsByEvent = new Map<string, number>()
          if (summaryEventIds.length > 0) {
            // No limit: these rows are summed, so a cap would undercount. Measured 18 November
            // 2026 at 92 rows for 200 events, far below PostgREST's 1,000-row response cap. The
            // explicit order keeps the read stable; if this ever nears 1,000 rows, move the sum
            // into SQL.
            const { data: bookingRows, error: bookingRowsError } = await supabase
              .from('bookings')
              .select('event_id, seats, is_reminder_only')
              .in('event_id', summaryEventIds)
              .in('status', BOOKED_STATUSES)
              .order('id')

            if (bookingRowsError) throw bookingRowsError

            for (const row of bookingRows ?? []) {
              // A reminder-only booking holds no seat. /events has always
              // excluded these; the dashboard counted them, so the same event
              // showed two different "N booked" figures.
              if ((row as { is_reminder_only?: boolean | null }).is_reminder_only === true) continue
              const eventId = row.event_id as string
              const seats = typeof row.seats === 'number' ? row.seats : Number(row.seats ?? 0)
              bookedSeatsByEvent.set(
                eventId,
                (bookedSeatsByEvent.get(eventId) ?? 0) + (Number.isFinite(seats) ? seats : 0),
              )
            }
          }

          const upcoming: EventSummary[] = (upcomingResult.data ?? []).map((event) => ({
            id: event.id as string,
            name: (event.name as string) ?? 'Untitled event',
            date: (event.date as string) ?? null,
            time: (event.time as string) ?? null,
            capacity: event.capacity ?? null,
            bookedSeatsCount: bookedSeatsByEvent.get(event.id as string) ?? 0,
          }))

          events.today = upcoming.filter((event) => event.date === todayIso)
          events.upcoming = upcoming.filter((event) => event.date !== todayIso)
        } catch (error) {
          console.error('Failed to load dashboard events:', error)
          events.error = 'Failed to load events'
        }
      })() : Promise.resolve(),

      canViewCalendarNotes ? (async () => {
        try {
          // Only today's notes and opening-hours changes are shown here; the calendar loads its
          // own month.
          const [notesResult, specialHoursResult] = await Promise.all([
            supabase
              .from('calendar_notes')
              .select('id, note_date, end_date, title')
              .lte('note_date', todayIso)
              .gte('end_date', todayIso)
              .order('note_date', { ascending: true })
              .order('start_time', { ascending: true, nullsFirst: true })
              .order('title', { ascending: true })
              .range(0, 99),
            // Shared reader, so the dashboard and /events cannot drift apart on
            // what an opening-hours change looks like.
            readSpecialHours(supabase, todayIso, todayIso),
          ])

          if (notesResult.error) throw notesResult.error
          if (specialHoursResult.status === 'failed') throw new Error(specialHoursResult.message)

          events.calendarNotes = (notesResult.data ?? []).map((note) => ({
            id: String(note.id),
            note_date: String(note.note_date),
            end_date: typeof note.end_date === 'string' ? note.end_date : String(note.note_date),
            title: typeof note.title === 'string' ? note.title : 'Calendar note',
          }))

          events.specialHours = specialHoursResult.data
        } catch (error) {
          console.error('Failed to load dashboard calendar notes or special hours:', error)
        }
      })() : Promise.resolve(),

      customers.permitted ? (async () => {
        try {
          // Walk-in and anonymised placeholders are not customers to count (BK-082).
          const { count, error } = await supabase
            .from('customers')
            .select('id', { count: 'exact', head: true })
            .eq('is_placeholder', false)
            .gte('created_at', startOfThisMonth)

          if (error) throw error

          customers.newThisMonth = count ?? 0
        } catch (error) {
          console.error('Failed to load dashboard customer metrics:', error)
          customers.error = 'Failed to load customer metrics'
        }
      })() : Promise.resolve(),

      messages.permitted ? (async () => {
        try {
          const { count, error } = await supabase
            .from('messages')
            .select('id', { count: 'exact', head: true })
            .eq('direction', 'inbound')
            .is('read_at', null)

          if (error) throw error

          messages.unread = count ?? 0
        } catch (error) {
          console.error('Failed to load dashboard message metrics:', error)
          messages.error = 'Failed to load message metrics'
        }
      })() : Promise.resolve(),

      // The private hire to-do list the manager's daily email carries, as counts.
      privateBookings.permitted ? (async () => {
        try {
          const { findPrivateHireToDo } = await import('@/services/private-bookings/attention')
          const toDo = await findPrivateHireToDo({ now: new Date(), db: createAdminClient() })
          privateBookings.toDo = {
            refundsOwed: toDo.refundsOwed.length,
            depositsDueBack: toDo.depositsDueBack.length,
            depositsOverdue: toDo.depositsDueBack.filter((deposit) => deposit.dueBy < todayIso).length,
            hiresToClose: toDo.hiresToClose.length,
            textsAwaitingApproval: toDo.textsAwaitingApproval,
          }
        } catch (error) {
          console.error('Failed to load the private hire to-do counts:', error)
        }
      })() : Promise.resolve(),

      privateBookings.permitted ? (async () => {
        try {
          // Upcoming and balance-due markers run in parallel. Balances are read only for the
          // window the page counts (today to 14 days ahead), and only with pricing access.
          const [upcomingPb, balanceDueResult] = await Promise.all([
            PrivateBookingService.getBookings({
              fromDate: todayIso,
              limit: 200,
              useAdmin: true,
            }),
            canViewPrivateBookingPricing
              ? supabase
                  .from('private_bookings_with_details')
                  .select('id, customer_name, customer_first_name, customer_last_name, balance_due_date, event_date, status, total_amount, calculated_total, gross_total, balance_remaining, final_payment_date')
                  .in('status', ['confirmed'])
                  .not('balance_due_date', 'is', null)
                  .gte('balance_due_date', todayIso)
                  .lte('balance_due_date', balanceDueHorizonIso)
                  .order('balance_due_date', { ascending: true })
                  .range(0, 999)
              : Promise.resolve({ data: [], error: null }),
          ])

          if (balanceDueResult.error) throw balanceDueResult.error

          const balanceDueRows = balanceDueResult.data ?? []
          let balancePayments: { booking_id?: unknown; amount?: unknown }[] = []

          const balanceDueBookingIds = balanceDueRows
            .map((booking) => (booking.id == null ? null : String(booking.id)))
            .filter((id): id is string => Boolean(id))

          if (balanceDueBookingIds.length > 0) {
            const { data: paymentRows, error: paymentsError } = await supabase
              .from('private_booking_payments')
              .select('booking_id, amount')
              .in('booking_id', balanceDueBookingIds)

            if (paymentsError) throw paymentsError

            balancePayments = paymentRows ?? []
          }

          privateBookings.upcoming = (upcomingPb.data ?? [])
            .filter((booking) => booking.status === 'draft' || booking.status === 'confirmed')
            .map((booking) => ({
              id: booking.id as string,
              customer_name: (booking.customer_name as string) ?? null,
              event_date: (booking.event_date as string) ?? null,
              start_time: (booking.start_time as string) ?? null,
              status: (booking.status as string) ?? null,
              hold_expiry: (booking.hold_expiry as string) ?? null,
            }))

          // Balance markers show the AMOUNT, so they need pricing access, not just
          // private-bookings access. The staff role holds view without view_pricing.
          privateBookings.balanceDueDates = canViewPrivateBookingPricing
            ? buildPrivateBookingBalanceDueSummaries(balanceDueRows, balancePayments)
            : []
        } catch (error) {
          console.error('Failed to load dashboard private bookings:', error)
          privateBookings.error = 'Failed to load private bookings'
        }
      })() : Promise.resolve(),

      parking.permitted ? (async () => {
        try {
          const upcomingRes = await supabase
            .from('parking_bookings')
            .select('id, customer_first_name, customer_last_name, vehicle_registration, start_at, payment_status')
            .gte('end_at', todayIso)
            .lte('start_at', calendarNotesHorizonIso)
            .in('status', ['pending_payment', 'confirmed'])
            .order('start_at', { ascending: true })
            .range(0, 199)

          if (upcomingRes.error) throw upcomingRes.error

          parking.upcoming = (upcomingRes.data ?? []).map((booking) => ({
            id: booking.id as string,
            customer_first_name: (booking.customer_first_name as string) ?? null,
            customer_last_name: (booking.customer_last_name as string) ?? null,
            vehicle_registration: (booking.vehicle_registration as string) ?? null,
            start_at: (booking.start_at as string) ?? null,
            payment_status: (booking.payment_status as string) ?? null,
          }))
          parking.pendingPayments = parking.upcoming.filter((booking) => booking.payment_status === 'pending').length
        } catch (error) {
          console.error('Failed to load dashboard parking bookings:', error)
          parking.error = 'Failed to load parking bookings'
        }
      })() : Promise.resolve(),

      invoices.permitted ? (async () => {
        try {
          const scheduleStatuses: Array<InvoiceSummary['status']> = [
            'sent',
            'partially_paid',
            'overdue',
          ]
          const [overdueListResult, dueTodayListResult] = await Promise.all([
            // Overdue invoices list (up to 5 for display in today's schedule). Its exact count is
            // the overdue count: one query with one filter, so the two cannot disagree.
            supabase
              .from('invoices')
              .select(
                `
                  id,
                  invoice_number,
                  total_amount,
                  status,
                  due_date,
                  vendor:invoice_vendors(name)
                `,
                { count: 'exact' }
              )
              .is('deleted_at', null)
              .in('status', scheduleStatuses)
              .lt('due_date', todayIso)
              .order('due_date', { ascending: true })
              .range(0, 4),
            // Invoices due today (up to 5 for display in today's schedule)
            supabase
              .from('invoices')
              .select(
                `
                  id,
                  invoice_number,
                  total_amount,
                  status,
                  due_date,
                  vendor:invoice_vendors(name)
                `
              )
              .is('deleted_at', null)
              .in('status', scheduleStatuses)
              .eq('due_date', todayIso)
              .order('due_date', { ascending: true })
              .range(0, 4),
          ])

          if (overdueListResult.error) throw overdueListResult.error
          if (dueTodayListResult.error) throw dueTodayListResult.error

          const toInvoiceSummary = (invoice: {
            id: unknown
            invoice_number: unknown
            total_amount: unknown
            status: unknown
            due_date: unknown
            vendor: unknown
          }): InvoiceSummary => ({
            id: invoice.id as string,
            invoice_number: (invoice.invoice_number as string) ?? null,
            total_amount: invoice.total_amount != null ? Number(invoice.total_amount) : null,
            status: (invoice.status as string) ?? null,
            due_date: (invoice.due_date as string) ?? null,
            vendor: (invoice.vendor as InvoiceSummary['vendor']) ?? null,
          })

          invoices.overdueCount = overdueListResult.count ?? 0
          invoices.overdue = (overdueListResult.data ?? []).map(toInvoiceSummary)
          invoices.dueToday = (dueTodayListResult.data ?? []).map(toInvoiceSummary)
        } catch (error) {
          console.error('Failed to load dashboard invoices:', error)
          invoices.error = 'Failed to load invoices'
        }
      })() : Promise.resolve(),

      receipts.permitted ? (async () => {
        try {
          const { data: statusCounts, error: statusError } = await supabase.rpc('count_receipt_statuses')

          if (statusError) throw statusError

          const countsRecord = Array.isArray(statusCounts) ? statusCounts[0] : statusCounts
          receipts.needsAttention = Number(countsRecord?.pending ?? 0)
        } catch (error) {
          console.error('Failed to load dashboard receipt metrics:', error)
          receipts.error = 'Failed to load receipt metrics'
        }
      })() : Promise.resolve(),

      systemHealth.permitted ? (async () => {
        try {
          const [smsResult, cronResult] = await Promise.all([
            supabase
              .from('messages')
              .select('id', { count: 'exact', head: true })
              .eq('status', 'failed')
              .gte('created_at', oneDayAgo),
            supabase
              .from('cron_job_runs')
              .select('id', { count: 'exact', head: true })
              .eq('status', 'failed')
              .gte('created_at', oneDayAgo),
          ])

          if (smsResult.error) throw smsResult.error

          systemHealth.smsFailures24h = smsResult.count ?? 0

          if (cronResult.error) {
            console.warn('Failed to fetch cron job runs, possibly table missing:', cronResult.error)
            systemHealth.failedCronJobs24h = 0
          } else {
            systemHealth.failedCronJobs24h = cronResult.count ?? 0
          }
        } catch (error) {
          console.error('Failed to load dashboard system health:', error)
          systemHealth.error = 'Failed to load system health'
        }
      })() : Promise.resolve(),
      // No private-hire money figures: the money cards came off the dashboard on purpose in March
      // 2026, and the two queries that still worked them out read total_amount, which is empty on
      // every booking (BK-220).

      rotaToday.permitted ? (async () => {
        try {
          const { data: shifts, error: rotaErr } = await supabase
            .from('rota_shifts')
            .select('employee_id, start_time')
            .eq('shift_date', todayIso)
            .eq('status', 'scheduled')
            .eq('is_open_shift', false)
            .not('employee_id', 'is', null)

          if (rotaErr) throw rotaErr

          const shiftRows = (shifts ?? []) as { employee_id: string; start_time: string | null }[]
          const empIds = [...new Set(shiftRows.map((s) => s.employee_id))]
          if (empIds.length > 0) {
            const { data: emps } = await supabase
              .from('employees')
              .select('employee_id, first_name, last_name, preferred_name')
              .in('employee_id', empIds)

            const nameById = new Map<string, string>()
            for (const e of (emps ?? []) as {
              employee_id: string
              first_name: string | null
              last_name: string | null
              preferred_name: string | null
            }[]) {
              // Empty fallback keeps the existing behaviour: an employee with no
              // usable name is skipped rather than rendered as a blank entry.
              const name = displayName(e, '')
              if (name) nameById.set(e.employee_id, name)
            }

            // List each staff member once, ordered by their earliest shift start
            // (start_time is a zero-padded HH:MM:SS string, so lexical compare ==
            // chronological). Names without a start sort last.
            const earliestByName = new Map<string, string | null>()
            for (const s of shiftRows) {
              const name = nameById.get(s.employee_id)
              if (!name) continue
              const existing = earliestByName.get(name)
              if (!earliestByName.has(name)) earliestByName.set(name, s.start_time ?? null)
              else if (s.start_time && (!existing || s.start_time < existing)) earliestByName.set(name, s.start_time)
            }
            rotaToday.staffOnRota = [...earliestByName.entries()]
              .sort(([nameA, startA], [nameB, startB]) => {
                if (startA && startB) return startA < startB ? -1 : startA > startB ? 1 : nameA.localeCompare(nameB)
                if (startA) return -1
                if (startB) return 1
                return nameA.localeCompare(nameB)
              })
              .map(([name]) => name)
          }
        } catch (error) {
          console.error('Failed to load rota:', error)
          rotaToday.error = 'Failed to load rota'
        }
      })() : Promise.resolve(),
    ])

    return {
      generatedAt: new Date().toISOString(),
      events,
      customers,
      messages,
      privateBookings,
      parking,
      invoices,
      receipts,
      cashingUp,
      tableBookings,
      systemHealth,
      rotaToday,
    }
}

/** The cache tag for one user's snapshot. The Refresh button clears only this one. */
export function dashboardUserTag(userId: string): string {
  return `dashboard-user-${userId}`
}

/**
 * The snapshot for the signed-in user. Wrapped in React's cache so the page's streamed sections,
 * which each ask for it, share one read per request.
 */
export const loadDashboardSnapshot = cache(async (): Promise<DashboardSnapshot> => {
  const supabase = await createClient()
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()

  if (error || !user) {
    throw new Error('Not authenticated')
  }

  const userId = user.id

  // Wrap unstable_cache with the userId baked into the key array so each user
  // gets their own isolated cache entry. Without this, Next.js may serve one
  // user's dashboard data to another user sharing the same cache tag.
  const fetchForUser = unstable_cache(
    async () => fetchDashboardSnapshotImpl(userId),
    // v2: the snapshot's shape changed in December 2026 (unused loads removed).
    ['dashboard-snapshot-v2', userId],
    // LOW-007: The 60s TTL is intentional. It acts as a short-lived fallback;
    // most invalidation happens via revalidateTag('dashboard') calls from
    // mutation server actions (bookings, invoices, rota, etc.), so stale data
    // is rare in practice.
    { revalidate: 60, tags: ['dashboard', dashboardUserTag(userId)] }
  )

  return fetchForUser()
})
