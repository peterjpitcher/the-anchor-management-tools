/**
 * The back-of-house table booking list: one read shared by `GET /api/boh/table-bookings` and the
 * BOH page's first render. Server only (service-role client, after the BOH permission check).
 */
import { fromZonedTime } from 'date-fns-tz'
import { getLondonDateIso } from '@/lib/foh/api-auth'
import { logger } from '@/lib/logger'
import { loadSeatAllergyBookingIds } from '@/lib/table-bookings/seat-allergies'
import { getTableBookingVisualState } from '@/lib/table-bookings/ui'

export type BohViewMode = 'day' | 'week' | 'month'

export function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

export function normalizeBohViewMode(value: string | null): BohViewMode {
  if (value === 'week' || value === 'month') {
    return value
  }
  return 'day'
}

function parseIsoDateMidday(value: string): Date | null {
  if (!isIsoDate(value)) return null
  const date = new Date(`${value}T12:00:00Z`)
  return Number.isFinite(date.getTime()) ? date : null
}

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function computeBohRange(dateIso: string, view: BohViewMode): {
  focusDate: string
  startDate: string
  endDate: string
} {
  const parsed = parseIsoDateMidday(dateIso) ?? parseIsoDateMidday(getLondonDateIso())

  if (!parsed) {
    const fallback = getLondonDateIso()
    return { focusDate: fallback, startDate: fallback, endDate: fallback }
  }

  const focusDate = toIsoDate(parsed)

  if (view === 'day') {
    return { focusDate, startDate: focusDate, endDate: focusDate }
  }

  if (view === 'week') {
    const start = new Date(parsed)
    const dayOffsetFromMonday = (start.getUTCDay() + 6) % 7
    start.setUTCDate(start.getUTCDate() - dayOffsetFromMonday)

    const end = new Date(start)
    end.setUTCDate(end.getUTCDate() + 6)

    return {
      focusDate,
      startDate: toIsoDate(start),
      endDate: toIsoDate(end)
    }
  }

  const start = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), 1, 12, 0, 0))
  const end = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 0, 12, 0, 0))

  return {
    focusDate,
    startDate: toIsoDate(start),
    endDate: toIsoDate(end)
  }
}

function normalizeCustomer(customer: any): {
  id: string | null
  first_name: string | null
  last_name: string | null
  mobile_number: string | null
  sms_status: string | null
} | null {
  if (!customer) return null

  const source = Array.isArray(customer) && customer.length > 0 ? customer[0] : customer
  if (!source || typeof source !== 'object') return null

  return {
    id: typeof source.id === 'string' ? source.id : null,
    first_name: typeof source.first_name === 'string' ? source.first_name : null,
    last_name: typeof source.last_name === 'string' ? source.last_name : null,
    mobile_number: typeof source.mobile_number === 'string' ? source.mobile_number : null,
    sms_status: typeof source.sms_status === 'string' ? source.sms_status : null
  }
}

function buildGuestName(customer: ReturnType<typeof normalizeCustomer>): string | null {
  if (!customer) return null

  const firstName = customer.first_name?.trim() || ''
  const lastName = customer.last_name?.trim() || ''
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim()

  return fullName || null
}

function normalizeClock(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, 5)
}

function deriveStartIso(booking: any): string | null {
  if (typeof booking.start_datetime === 'string' && booking.start_datetime) {
    return booking.start_datetime
  }

  if (!isIsoDate(String(booking.booking_date || ''))) {
    return null
  }

  const clock = normalizeClock(booking.booking_time)
  if (!clock) return null

  try {
    return fromZonedTime(`${booking.booking_date}T${clock}:00`, 'Europe/London').toISOString()
  } catch {
    return null
  }
}

function deriveEndIso(booking: any, startIso: string | null): string | null {
  if (typeof booking.end_datetime === 'string' && booking.end_datetime) {
    return booking.end_datetime
  }

  if (!startIso) return null

  const startMs = Date.parse(startIso)
  if (!Number.isFinite(startMs)) return null

  const durationMinutes = Math.max(
    30,
    Number(booking.duration_minutes || (booking.booking_type === 'sunday_lunch' ? 120 : 90))
  )

  return new Date(startMs + durationMinutes * 60 * 1000).toISOString()
}

function deriveVisualStatus(booking: {
  status: string | null
  payment_status?: string | null
  seated_at?: string | null
  left_at?: string | null
  no_show_at?: string | null
}): string {
  return getTableBookingVisualState(booking)
}

function isSchemaCompatibilityError(error: unknown): boolean {
  const message = String((error as { message?: string } | null)?.message || '').toLowerCase()
  return (
    message.includes('does not exist')
    || message.includes('unknown column')
    || message.includes('undefined column')
    || message.includes('undefined table')
  )
}

// Set by the communal seating conversion (migration 20260611000000_communal_event_seating).
const CONVERTED_TO_COMMUNAL_REASON = 'converted_to_communal_seating'

/**
 * The most rows the list returns for one range. PostgREST answers at most 1,000 rows a request, so
 * the rows are read a page at a time up to this cap; a range with more says so (`truncated`) rather
 * than silently dropping the rest. A whole month at the pub is a few hundred bookings.
 */
export const BOH_LIST_ROW_CAP = 3000
const BOH_LIST_PAGE_SIZE = 1000

// Each booking's table assignments come embedded in the same read, joined on the booking, rather
// than as a second query with every booking id in an IN list (a month's worth made a URL too long
// to send).
const ASSIGNMENTS_EMBED = 'assignments:booking_table_assignments(table_id,start_datetime,end_datetime)'

/**
 * Reads every page of a table_bookings query up to `cap` rows. `build` makes a fresh query for one
 * page; the order must be total (booking date, time, then id) so pages never overlap or skip.
 */
async function readPaged(
  build: () => any,
  cap: number
): Promise<{ data: any[]; truncated: boolean; error: unknown | null }> {
  const rows: any[] = []
  for (let from = 0; from <= cap; from += BOH_LIST_PAGE_SIZE) {
    // One row past the cap, so a range of exactly `cap` rows is not reported as cut off.
    const to = Math.min(from + BOH_LIST_PAGE_SIZE, cap + 1) - 1
    const result = await build().range(from, to)
    if (result.error) return { data: [], truncated: false, error: result.error }
    const page = result.data || []
    rows.push(...page)
    if (page.length < to - from + 1) break
  }
  const truncated = rows.length > cap
  return { data: truncated ? rows.slice(0, cap) : rows, truncated, error: null }
}

async function loadBookingsRows(
  supabase: any,
  input: { startDate: string; endDate: string; cap: number }
): Promise<{ data: any[]; truncated: boolean; error: unknown | null }> {
  const attempts = [
    `id, booking_reference, booking_date, booking_time, party_size, committed_party_size, booking_type, booking_purpose, status, payment_status, payment_method, deposit_amount, deposit_amount_locked, deposit_waived, deposit_review_needed_at, special_requirements, allergies, dietary_requirements, high_chair_count, is_outside_seating, seated_at, left_at, no_show_at, cancelled_at, cancelled_by, start_datetime, end_datetime, duration_minutes, hold_expires_at, created_at, updated_at, customer_id, event_id, customer:customers!table_bookings_customer_id_fkey(id,first_name,last_name,mobile_number,sms_status), ${ASSIGNMENTS_EMBED}`,
    `id, booking_reference, booking_date, booking_time, party_size, booking_type, status, payment_status, payment_method, deposit_amount, deposit_amount_locked, deposit_waived, special_requirements, seated_at, left_at, no_show_at, cancelled_at, start_datetime, end_datetime, duration_minutes, created_at, updated_at, customer_id, event_id, customer:customers!table_bookings_customer_id_fkey(id,first_name,last_name,mobile_number,sms_status), ${ASSIGNMENTS_EMBED}`,
    `id, booking_reference, booking_date, booking_time, party_size, booking_type, status, special_requirements, duration_minutes, no_show_at, cancelled_at, created_at, updated_at, customer_id, customer:customers!table_bookings_customer_id_fkey(id,first_name,last_name,mobile_number,sms_status), ${ASSIGNMENTS_EMBED}`,
    'id, booking_reference, booking_date, booking_time, party_size, booking_type, status, special_requirements, duration_minutes, no_show_at, cancelled_at, created_at, updated_at, customer_id, customer:customers!table_bookings_customer_id_fkey(id,first_name,last_name,mobile_number)'
  ]

  let lastError: unknown | null = null

  for (const select of attempts) {
    const result = await readPaged(
      () => supabase.from('table_bookings')
        .select(select)
        .gte('booking_date', input.startDate)
        .lte('booking_date', input.endDate)
        // Converting an event to communal seating cancels its linked table bookings, but the
        // guests still hold confirmed event tickets; listing them as cancellations misleads staff.
        .or(`cancellation_reason.is.null,cancellation_reason.neq.${CONVERTED_TO_COMMUNAL_REASON}`)
        .order('booking_date', { ascending: true })
        .order('booking_time', { ascending: true })
        .order('id', { ascending: true }),
      input.cap
    )

    if (!result.error) {
      return result
    }

    lastError = result.error

    if (!isSchemaCompatibilityError(result.error)) {
      break
    }
  }

  return { data: [], truncated: false, error: lastError }
}

async function loadTablesRows(
  supabase: any
): Promise<{ data: any[]; error: unknown | null }> {
  const attempts = [
    'id, name, table_number, capacity, area, area_id, is_bookable',
    'id, name, table_number, capacity, area, is_bookable',
    'id, table_number, capacity, area'
  ]

  let lastError: unknown | null = null

  for (const select of attempts) {
    const result = await supabase.from('tables')
      .select(select)
      .order('table_number', { ascending: true, nullsFirst: false })

    if (!result.error) {
      return { data: (result.data || []), error: null }
    }

    lastError = result.error

    if (!isSchemaCompatibilityError(result.error)) {
      break
    }
  }

  return { data: [], error: lastError }
}

// The columns the previous-period comparison needs: party size for covers, and the fields
// deriveVisualStatus reads, so the summary's statuses match the full list's exactly.
const SUMMARY_SELECT = 'id, booking_date, booking_time, party_size, status, payment_status, seated_at, left_at, no_show_at'

/**
 * The slim rows behind `?summary=1`: the same date range and the same communal-seating exclusion as
 * the full list, but no customer join and none of the tables, areas, assignments, events, deposit
 * review or seat allergy reads. The back-of-house screen uses it only for the five comparison
 * figures against the previous period, which read status, visual status, party size and the
 * seated and left times.
 */
async function loadSummaryRows(
  supabase: any,
  input: { startDate: string; endDate: string; cap: number }
): Promise<{ data: any[]; truncated: boolean; error: unknown | null }> {
  return readPaged(
    () => supabase.from('table_bookings')
      .select(SUMMARY_SELECT)
      .gte('booking_date', input.startDate)
      .lte('booking_date', input.endDate)
      .or(`cancellation_reason.is.null,cancellation_reason.neq.${CONVERTED_TO_COMMUNAL_REASON}`)
      .order('booking_date', { ascending: true })
      .order('booking_time', { ascending: true })
      .order('id', { ascending: true }),
    input.cap
  )
}

function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error(String((error as { message?: string } | null)?.message || error))
}

export type BohTableRecord = {
  id: string
  name: string
  table_number: string | null
  capacity: number | null
  area_id: string | null
  area: string | null
  is_bookable: boolean
}

export type BohAssignedTable = BohTableRecord & {
  start_datetime: string | null
  end_datetime: string | null
}

/** One booking as the back-of-house list shows it (`GET /api/boh/table-bookings`). */
export type BohListBooking = {
  id: string
  booking_reference: string | null
  booking_date: string
  booking_time: string
  party_size: number | null
  committed_party_size: number | null
  booking_type: string | null
  booking_purpose: string | null
  status: string | null
  visual_status: string
  special_requirements: string | null
  allergies: string[]
  guest_allergies: boolean
  dietary_requirements: string[]
  seated_at: string | null
  left_at: string | null
  no_show_at: string | null
  cancelled_at: string | null
  cancelled_by: string | null
  hold_expires_at: string | null
  payment_status: string | null
  payment_method: string | null
  deposit_amount: number | null
  deposit_amount_locked: number | null
  deposit_waived: boolean | null
  deposit_review_needed: boolean
  high_chair_count: number
  is_outside_seating: boolean
  created_at: string | null
  updated_at: string | null
  customer: ReturnType<typeof normalizeCustomer>
  guest_name: string | null
  event_id: string | null
  event_name: string | null
  assigned_tables: BohAssignedTable[]
  table_names: string[]
  assignment_count: number
  start_datetime: string | null
  end_datetime: string | null
}

export type BohListData = {
  view: BohViewMode
  focus_date: string
  range_start_date: string
  range_end_date: string
  total: number
  /** True when the range held more than BOH_LIST_ROW_CAP bookings and the list stops there. */
  truncated: boolean
  tables: BohTableRecord[]
  bookings: BohListBooking[]
}

export type BohSummaryData = {
  view: BohViewMode
  summary: true
  focus_date: string
  range_start_date: string
  range_end_date: string
  total: number
  truncated: boolean
  bookings: Array<{
    id: string
    booking_date: string
    booking_time: string
    party_size: number | null
    status: string | null
    visual_status: string
    seated_at: string | null
    left_at: string | null
    no_show_at: string | null
  }>
}

type LoadResult<T> = { ok: true; data: T } | { ok: false; error: string }

/**
 * The previous period's slim list (`?summary=1`). Call only after the back-of-house permission
 * check: `supabase` is the service-role client.
 */
export async function loadBohSummary(
  supabase: any,
  input: { view: BohViewMode; date: string; cap?: number }
): Promise<LoadResult<BohSummaryData>> {
  const range = computeBohRange(input.date, input.view)
  const summaryLoad = await loadSummaryRows(supabase, {
    startDate: range.startDate,
    endDate: range.endDate,
    cap: input.cap ?? BOH_LIST_ROW_CAP
  })

  if (summaryLoad.error) {
    logger.error('[boh/table-bookings] failed to load the booking summary', {
      error: toError(summaryLoad.error),
      metadata: { rangeStart: range.startDate, rangeEnd: range.endDate }
    })
    return { ok: false, error: 'Failed to load table bookings' }
  }

  const bookings = summaryLoad.data.map((row) => ({
    id: row.id,
    booking_date: row.booking_date,
    booking_time: row.booking_time,
    party_size: row.party_size ?? null,
    status: row.status || null,
    visual_status: deriveVisualStatus({
      status: row.status || null,
      payment_status: row.payment_status || null,
      seated_at: row.seated_at || null,
      left_at: row.left_at || null,
      no_show_at: row.no_show_at || null
    }),
    seated_at: row.seated_at || null,
    left_at: row.left_at || null,
    no_show_at: row.no_show_at || null
  }))

  return {
    ok: true,
    data: {
      view: input.view,
      summary: true,
      focus_date: range.focusDate,
      range_start_date: range.startDate,
      range_end_date: range.endDate,
      total: bookings.length,
      truncated: summaryLoad.truncated,
      bookings
    }
  }
}

/**
 * The full back-of-house list for the range around `date`: bookings with their customer, tables,
 * event name, deposit-review flag and seat-allergy marker, plus every table. Used by the list route
 * and by the BOH page for its first render. Call only after the back-of-house permission check:
 * `supabase` is the service-role client.
 */
export async function loadBohBookingsList(
  supabase: any,
  input: { view: BohViewMode; date: string; cap?: number }
): Promise<LoadResult<BohListData>> {
  const { view } = input
  const range = computeBohRange(input.date, view)

  const [bookingsLoad, tablesLoad, tableAreasResult] = await Promise.all([
    loadBookingsRows(supabase, {
      startDate: range.startDate,
      endDate: range.endDate,
      cap: input.cap ?? BOH_LIST_ROW_CAP
    }),
    loadTablesRows(supabase),
    supabase.from('table_areas')
      .select('id, name')
      .order('name', { ascending: true })
  ])

  if (bookingsLoad.error) {
    logger.error('[boh/table-bookings] failed to load bookings', {
      error: toError(bookingsLoad.error),
      metadata: { rangeStart: range.startDate, rangeEnd: range.endDate }
    })
    return { ok: false, error: 'Failed to load table bookings' }
  }

  if (tablesLoad.error) {
    logger.error('[boh/table-bookings] failed to load tables', {
      error: toError(tablesLoad.error),
      metadata: { rangeStart: range.startDate, rangeEnd: range.endDate }
    })
    return { ok: false, error: 'Failed to load tables' }
  }

  if (bookingsLoad.truncated) {
    logger.warn('[boh/table-bookings] range has more bookings than the list shows', {
      metadata: { rangeStart: range.startDate, rangeEnd: range.endDate, cap: input.cap ?? BOH_LIST_ROW_CAP }
    })
  }

  const bookingRows = bookingsLoad.data

  const bookingIds = bookingRows
    .map((row) => (typeof row.id === 'string' ? row.id : null))
    .filter((value): value is string => Boolean(value))

  const eventIds = Array.from(
    new Set(
      bookingRows
        .map((row) => (typeof row.event_id === 'string' ? row.event_id : null))
        .filter((value): value is string => Boolean(value))
    )
  )

  // Guests whose own seat records an allergy raise the booking's Allergy marker (spec section 3.5).
  // Service-role only, after the BOH permission check. Never rejects: a failed read is logged and
  // only loses that marker.
  const [seatAllergyIds, eventsResult] = await Promise.all([
    loadSeatAllergyBookingIds(bookingIds),
    eventIds.length > 0
      ? supabase.from('events').select('id, name').in('id', eventIds)
      : Promise.resolve({ data: [], error: null })
  ])

  const eventNameById = new Map<string, string>()
  if (!eventsResult.error) {
    for (const row of (eventsResult.data || [])) {
      if (typeof row?.id === 'string' && typeof row?.name === 'string' && row.name.trim().length > 0) {
        eventNameById.set(row.id, row.name.trim())
      }
    }
  }

  const areaNameById = new Map<string, string>()
  if (!tableAreasResult.error) {
    for (const row of (tableAreasResult.data || [])) {
      if (typeof row?.id === 'string' && typeof row?.name === 'string') {
        areaNameById.set(row.id, row.name)
      }
    }
  }

  const tableById = new Map<string, BohTableRecord>()

  const allTables: BohTableRecord[] = tablesLoad.data.map((row) => {
    const record: BohTableRecord = {
      id: row.id,
      name: row.name || row.table_number || 'Unnamed table',
      table_number: typeof row.table_number === 'string' ? row.table_number : null,
      capacity: typeof row.capacity === 'number' ? row.capacity : null,
      area_id: typeof row.area_id === 'string' ? row.area_id : null,
      area: typeof row.area_id === 'string'
        ? areaNameById.get(row.area_id) || row.area || null
        : row.area || null,
      is_bookable: row.is_bookable !== false
    }

    if (typeof record.id === 'string') {
      tableById.set(record.id, record)
    }

    return record
  })

  const tableNumberCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

  const mappedBookings = bookingRows
    .map((row) => {
      const customer = normalizeCustomer(row.customer)
      const guestName = buildGuestName(customer)
      const eventName = typeof row.event_id === 'string' ? eventNameById.get(row.event_id) || null : null
      const assignments: any[] = Array.isArray(row.assignments) ? row.assignments : []

      const assignedTables = assignments
        .map((assignment): BohAssignedTable | null => {
          const table = tableById.get(assignment?.table_id)
          if (!table) return null

          return {
            ...table,
            start_datetime: assignment.start_datetime || null,
            end_datetime: assignment.end_datetime || null
          }
        })
        .filter((value): value is BohAssignedTable => Boolean(value))
        .sort((a, b) => {
          const aNumber = a.table_number || ''
          const bNumber = b.table_number || ''
          if (aNumber && bNumber) {
            const byNumber = tableNumberCollator.compare(aNumber, bNumber)
            if (byNumber !== 0) return byNumber
          }

          return tableNumberCollator.compare(a.name || '', b.name || '')
        })

      const startIso = deriveStartIso(row)
      const endIso = deriveEndIso(row, startIso)
      const visualStatus = deriveVisualStatus({
        status: row.status || null,
        payment_status: row.payment_status || null,
        seated_at: row.seated_at || null,
        left_at: row.left_at || null,
        no_show_at: row.no_show_at || null
      })

      const tableNames = assignedTables.map((table) => table.name || table.table_number || 'Unknown table')

      const booking: BohListBooking = {
        id: row.id,
        booking_reference: row.booking_reference || null,
        booking_date: row.booking_date,
        booking_time: row.booking_time,
        party_size: row.party_size ?? null,
        committed_party_size: row.committed_party_size ?? null,
        booking_type: row.booking_type || null,
        booking_purpose: row.booking_purpose || null,
        status: row.status || null,
        visual_status: visualStatus,
        special_requirements: row.special_requirements || null,
        // For the Allergy and Note marker on the list (BK-052). Absent on the older fallback selects.
        allergies: Array.isArray(row.allergies) ? row.allergies : [],
        guest_allergies: seatAllergyIds.has(row.id),
        dietary_requirements: Array.isArray(row.dietary_requirements) ? row.dietary_requirements : [],
        seated_at: row.seated_at || null,
        left_at: row.left_at || null,
        no_show_at: row.no_show_at || null,
        cancelled_at: row.cancelled_at || null,
        cancelled_by: row.cancelled_by || null,
        hold_expires_at: row.hold_expires_at || null,
        payment_status: row.payment_status || null,
        payment_method: row.payment_method || null,
        deposit_amount: row.deposit_amount ?? null,
        deposit_amount_locked: row.deposit_amount_locked ?? null,
        deposit_waived: row.deposit_waived ?? null,
        // A party-size change left the deposit for a manager to settle (BK-043, D20). Read from the
        // same row; absent on the older fallback selects, where it reads as no.
        deposit_review_needed: Boolean(row.deposit_review_needed_at),
        high_chair_count: typeof row.high_chair_count === 'number' ? row.high_chair_count : 0,
        is_outside_seating: row.is_outside_seating === true,
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
        customer,
        guest_name: guestName,
        event_id: row.event_id || null,
        event_name: eventName,
        assigned_tables: assignedTables,
        table_names: tableNames,
        assignment_count: assignedTables.length,
        start_datetime: startIso,
        end_datetime: endIso
      }
      return { booking, sortKey: startIso || `${row.booking_date}T${row.booking_time || '00:00'}` }
    })
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey))

  const bookings = mappedBookings.map(({ booking }) => booking)

  return {
    ok: true,
    data: {
      view,
      focus_date: range.focusDate,
      range_start_date: range.startDate,
      range_end_date: range.endDate,
      total: bookings.length,
      truncated: bookingsLoad.truncated,
      tables: allTables,
      bookings
    }
  }
}
