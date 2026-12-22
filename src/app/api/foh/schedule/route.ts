import { NextRequest, NextResponse } from 'next/server'
import { fromZonedTime } from 'date-fns-tz'
import { requireFohPermission } from '@/lib/foh/api-auth'
import { resolveTradingDayNow } from '@/lib/business-hours/trading-day'
import { whenLondonClockReaches } from '@/lib/dateUtils'
import { logger } from '@/lib/logger'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadSeatAllergyBookingIds } from '@/lib/table-bookings/seat-allergies'
import { depositHeldFromRefunds, loadCompletedDepositRefundsGbp } from '@/lib/table-bookings/deposit-held'
import { loadDayLoads, type DayLoad } from '@/services/day-load'
import { loadSeriesOccurrencesInRange } from '@/lib/events/series-data'
import { describeOccurrenceLine } from '@/lib/events/series'

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

function normalizeClock(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, 5)
}

function buildGuestName(customer: any): string | null {
  if (!customer) return null

  const source =
    Array.isArray(customer) && customer.length > 0
      ? customer[0]
      : customer

  const firstName = typeof source?.first_name === 'string' ? source.first_name.trim() : ''
  const lastName = typeof source?.last_name === 'string' ? source.last_name.trim() : ''
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim()

  return fullName || null
}

/**
 * The guest's phone number, for the booking panel: staff ring a party that is late. This route is
 * staff only (table_bookings view), the same people who can already search customers by phone.
 */
function buildGuestPhone(customer: any): string | null {
  const source = Array.isArray(customer) ? customer[0] : customer
  const e164 = typeof source?.mobile_e164 === 'string' ? source.mobile_e164.trim() : ''
  const raw = typeof source?.mobile_number === 'string' ? source.mobile_number.trim() : ''
  return e164 || raw || null
}

/**
 * Today's no-shows, for the greyed list with 'Undo no-show' (owner decision, 22 November 2026).
 * They are listed for the day they happened only, so they never pile up, and they are kept out of
 * the lanes so a no-show never reads as a table in use. A failed read loses the list, not the floor.
 */
async function loadNoShowRows(supabase: any, date: string): Promise<any[]> {
  try {
    const { data, error } = await supabase.from('table_bookings')
      .select('id, booking_reference, booking_time, party_size, booking_type, status, no_show_at, start_datetime, end_datetime, event_booking_id, customer:customers!table_bookings_customer_id_fkey(first_name,last_name,mobile_e164,mobile_number)')
      .eq('booking_date', date)
      .eq('status', 'no_show')
      .order('booking_time', { ascending: true })
    if (error) throw error
    return data || []
  } catch (error) {
    logger.error('FOH schedule could not load the day\'s no-shows', { error: errorForLog(error), metadata: { date } })
    return []
  }
}

function isActiveEventBookingForCapacity(booking: any): boolean {
  if (!booking) return false
  if (booking.status === 'confirmed') return true
  if (booking.status !== 'pending_payment') return false
  if (!booking.hold_expires_at) return true
  const holdMs = Date.parse(booking.hold_expires_at)
  return Number.isFinite(holdMs) && holdMs > Date.now()
}

function formatLondonClockFromIso(value: string | null | undefined): string {
  if (!value) return '00:00'
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return '00:00'
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(parsed))
}

function buildPrivateBookingGuestName(privateBooking: any): string {
  const firstName =
    typeof privateBooking?.customer_first_name === 'string'
      ? privateBooking.customer_first_name.trim()
      : ''
  const lastName =
    typeof privateBooking?.customer_last_name === 'string'
      ? privateBooking.customer_last_name.trim()
      : ''
  const explicitName =
    typeof privateBooking?.customer_name === 'string'
      ? privateBooking.customer_name.trim()
      : ''

  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim()
  return fullName || explicitName || 'Private booking'
}

function shiftIsoDate(dateIso: string, dayDelta: number): string {
  const parsed = new Date(`${dateIso}T12:00:00Z`)
  if (!Number.isFinite(parsed.getTime())) return dateIso
  parsed.setUTCDate(parsed.getUTCDate() + dayDelta)
  return parsed.toISOString().slice(0, 10)
}

// The first moment the London clock shows the time, which is how a start or finish on the wall
// reads. fromZonedTime lands an hour out for 01:00 to 01:59 on both clock-change nights.
function toLondonIso(dateIso: string | null, clock: string | null, fallbackClock: string): string | null {
  if (!dateIso || !isIsoDate(dateIso)) return null
  const normalizedClock = normalizeClock(clock) || fallbackClock
  return whenLondonClockReaches(dateIso, normalizedClock)?.toISOString() ?? null
}

/** The day's load, or null when it cannot be read (the screen then says the figures are missing). */
async function loadFohDayLoad(date: string): Promise<DayLoad | null> {
  try {
    const loads = await loadDayLoads(date, date, { db: createAdminClient(), withHours: false })
    return loads.get(date) ?? null
  } catch (error) {
    console.error('Failed to load the day load for FOH', error)
    return null
  }
}

type PrivateHireBlockRow = {
  table_id: string
  blocked_from: string
  blocked_until: string
  booking: {
    id: string
    customer_name: string | null
    customer_first_name: string | null
    customer_last_name: string | null
    event_type: string | null
    start_time: string | null
    guest_count: number | null
  }
}

/**
 * The tables private hires take off sale between two instants, with each hire's name and size.
 * Never throws: a failed read comes back as an error with no blocks, so the screen can say so.
 */
async function loadPrivateHireTableBlocks(
  fromIso: string,
  untilIso: string,
): Promise<{ blocks: PrivateHireBlockRow[]; error: unknown | null }> {
  try {
    const admin = createAdminClient()
    const { data: blocks, error } = await admin.rpc('private_hire_table_blocks', {
      p_window_start: fromIso,
      p_window_end: untilIso,
    })
    if (error) return { blocks: [], error }

    const rows = (blocks ?? []) as Array<{ private_booking_id: string; table_id: string; blocked_from: string; blocked_until: string }>
    const bookingIds = Array.from(new Set(rows.map((row) => row.private_booking_id)))
    if (bookingIds.length === 0) return { blocks: [], error: null }

    const { data: bookings, error: bookingsError } = await admin
      .from('private_bookings')
      .select('id, customer_name, customer_first_name, customer_last_name, event_type, start_time, guest_count')
      .in('id', bookingIds)
    if (bookingsError) return { blocks: [], error: bookingsError }

    const bookingById = new Map(
      ((bookings ?? []) as PrivateHireBlockRow['booking'][]).map((booking) => [booking.id, booking]),
    )
    return {
      blocks: rows.flatMap((row) => {
        const booking = bookingById.get(row.private_booking_id)
        return booking
          ? [{ table_id: row.table_id, blocked_from: row.blocked_from, blocked_until: row.blocked_until, booking }]
          : []
      }),
      error: null,
    }
  } catch (error) {
    return { blocks: [], error }
  }
}

type ServiceWindow = {
  start_time: string
  end_time: string
  end_next_day: boolean
  kitchen_start_time: string | null
  kitchen_end_time: string | null
  kitchen_end_next_day: boolean
  kitchen_closed: boolean
  // 'closed': the pub is shut all day. The times are only a neutral span to draw the
  // timeline on, so the screen must not present them as hours.
  source: 'fallback' | 'business_hours' | 'closed'
}

type PrivateBlockForTable = {
  table_id: string
  block: {
    id: string
    booking_reference: string
    guest_name: string
    booking_time: string
    party_size: number | null
    booking_type: 'private'
    booking_purpose: 'private_hire'
    status: 'private_block'
    notes: string | null
    seated_at: null
    left_at: null
    no_show_at: null
    assigned_table_ids: string[]
    assignment_count: number
    start_datetime: string
    end_datetime: string
    is_private_block: true
    private_booking_id: string
    high_chair_count: number
    is_outside_seating: boolean
    requires_accessible_table: boolean
    table_pinned: boolean
  }
}

/**
 * Parts of the floor that could not be loaded. Each one is drawn as if empty, so the screen must
 * say so (BK-179); the iPad shows a banner and the next poll tries again.
 */
export type FohScheduleLoadWarning = 'private_hires' | 'event_names' | 'communal_event_seats' | 'standing_event_guests' | 'table_areas'

function errorForLog(error: unknown): Error {
  return new Error(String((error as { message?: unknown } | null)?.message ?? error))
}

function isMissingSchemaError(error: unknown): boolean {
  const message = String((error as { message?: string } | null)?.message || '').toLowerCase()
  return (
    message.includes('does not exist')
    || message.includes('unknown column')
    || message.includes('undefined column')
    || message.includes('undefined table')
  )
}

async function loadScheduleBookingRows(
  supabase: any,
  date: string,
): Promise<{ data: any[]; error: unknown | null }> {
  const attempts = [
    'id, booking_reference, booking_date, booking_time, party_size, booking_type, booking_purpose, status, payment_status, payment_method, deposit_amount, deposit_amount_locked, hold_expires_at, special_requirements, allergies, dietary_requirements, celebration_type, internal_notes, seated_at, left_at, no_show_at, start_datetime, end_datetime, event_id, deposit_waived, high_chair_count, is_outside_seating, requires_accessible_table, table_pinned, christmas_course_counts, guest_confirmed_at, customer:customers!table_bookings_customer_id_fkey(first_name,last_name,mobile_e164,mobile_number)',
    'id, booking_reference, booking_date, booking_time, party_size, booking_type, booking_purpose, status, payment_status, payment_method, deposit_amount, hold_expires_at, special_requirements, seated_at, left_at, no_show_at, start_datetime, end_datetime, event_id, deposit_waived, customer:customers!table_bookings_customer_id_fkey(first_name,last_name)',
    'id, booking_reference, booking_date, booking_time, party_size, booking_type, booking_purpose, status, special_requirements, seated_at, left_at, no_show_at, start_datetime, end_datetime, event_id, customer:customers!table_bookings_customer_id_fkey(first_name,last_name)',
  ]

  let lastError: unknown | null = null

  for (const select of attempts) {
    const result = await supabase.from('table_bookings')
      .select(select)
      .eq('booking_date', date)
      // Show all bookings for the day except terminal states:
      //   - not cancelled (table is free again)
      //   - not no_show (guest never arrived, table was never used)
      // Departed guests (left_at IS NOT NULL) remain visible so FOH staff
      // can see the full day's bookings. The UI uses left_at for styling.
      .not('status', 'in', '("cancelled","no_show")')
      .order('booking_time', { ascending: true })

    if (!result.error) {
      return { data: result.data || [], error: null }
    }

    lastError = result.error
    if (!isMissingSchemaError(result.error)) {
      return { data: [], error: result.error }
    }
  }

  return { data: [], error: lastError }
}

export async function GET(request: NextRequest) {
  const auth = await requireFohPermission('view')
  if (!auth.ok) {
    return auth.response
  }

  const { supabase } = auth

  // The trading day in force, not the calendar date: from midnight until a late close (1am on
  // New Year's Eve) the floor is still working the night before. With no date asked for, that
  // is the day shown, and the screen is told it so it returns to it rather than to the calendar.
  const tradingDayNowPromise = resolveTradingDayNow(supabase)
  const dateParam = request.nextUrl.searchParams.get('date')
  const date = dateParam && isIsoDate(dateParam) ? dateParam : (await tradingDayNowPromise).date

  const [tablesResult, bookingsResult, businessHoursResult, specialHoursResult, tableAreasResult, tradingDayNow] = await Promise.all([
    supabase.from('tables')
      .select('id, table_number, name, capacity, area, area_id, is_bookable')
      .order('table_number', { ascending: true, nullsFirst: false })
      .order('name', { ascending: true, nullsFirst: false }),
    loadScheduleBookingRows(supabase, date),
    // Effective-dated: a day_of_week lookup returns an arbitrary row once more
    // than one version of the weekly hours exists.
    supabase.rpc('business_hours_for_date', { p_date: date }),
    supabase.from('special_hours')
      .select('opens, closes, is_closed, kitchen_opens, kitchen_closes, is_kitchen_closed')
      .eq('date', date)
      .maybeSingle(),
    supabase.from('table_areas')
      .select('id, name')
      .order('name', { ascending: true }),
    tradingDayNowPromise
  ])

  if (tablesResult.error) {
    return NextResponse.json({ error: 'Failed to load tables' }, { status: 500 })
  }

  if (bookingsResult.error) {
    return NextResponse.json({ error: 'Failed to load schedule bookings' }, { status: 500 })
  }

  const loadWarnings: FohScheduleLoadWarning[] = []
  const warn = (warning: FohScheduleLoadWarning, error: unknown) => {
    loadWarnings.push(warning)
    logger.error('FOH schedule could not load part of the floor', {
      error: errorForLog(error),
      metadata: { date, warning },
    })
  }

  const areaNameById = new Map<string, string>()
  if (tableAreasResult.error) {
    warn('table_areas', tableAreasResult.error)
  } else {
    for (const row of (tableAreasResult.data || [])) {
      if (row?.id && row?.name) {
        areaNameById.set(row.id, row.name)
      }
    }
  }

  const fallbackServiceWindow: ServiceWindow = {
    start_time: '09:00',
    end_time: '23:00',
    end_next_day: false,
    kitchen_start_time: null,
    kitchen_end_time: null,
    kitchen_end_next_day: false,
    kitchen_closed: false,
    source: 'fallback'
  }

  let serviceWindow: ServiceWindow = fallbackServiceWindow

  if (!businessHoursResult.error && !specialHoursResult.error) {
    const specialHours = (specialHoursResult.data || null) as any
    // The resolver returns a set, so take the single row it yields.
    const businessHours = (((businessHoursResult.data || []) as any[])[0] || null) as any
    const isClosed = Boolean(
      specialHours
        ? specialHours.is_closed
        : businessHours?.is_closed
    )
    const isKitchenClosed = Boolean(
      specialHours
        ? specialHours.is_kitchen_closed
        : businessHours?.is_kitchen_closed
    )
    const opens = normalizeClock(specialHours?.opens ?? businessHours?.opens ?? null)
    const closes = normalizeClock(specialHours?.closes ?? businessHours?.closes ?? null)
    const kitchenOpens = normalizeClock(specialHours?.kitchen_opens ?? businessHours?.kitchen_opens ?? null)
    const kitchenCloses = normalizeClock(specialHours?.kitchen_closes ?? businessHours?.kitchen_closes ?? null)

    if (isClosed) {
      serviceWindow = { ...fallbackServiceWindow, source: 'closed' }
    } else if (opens && closes) {
      serviceWindow = {
        start_time: opens,
        end_time: closes,
        end_next_day: closes <= opens,
        kitchen_start_time: !isKitchenClosed && kitchenOpens ? kitchenOpens : null,
        kitchen_end_time: !isKitchenClosed && kitchenCloses ? kitchenCloses : null,
        kitchen_end_next_day:
          Boolean(!isKitchenClosed && kitchenOpens && kitchenCloses && kitchenCloses <= kitchenOpens),
        kitchen_closed: isKitchenClosed,
        source: 'business_hours'
      }
    }
  }

  const tableNumberCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
  const tables = (tablesResult.data || [])
    .map((table) => {
      const areaName = table.area_id ? areaNameById.get(table.area_id) || null : null
      return {
        id: table.id,
        name: table.name || table.table_number,
        table_number: table.table_number || null,
        capacity: table.capacity,
        area_id: table.area_id || null,
        area: areaName || table.area || null,
        is_bookable: table.is_bookable !== false
      }
    })
    .filter((table) => table.is_bookable)
    .sort((a, b) => {
      const aNumber = a.table_number || ''
      const bNumber = b.table_number || ''

      if (aNumber && bNumber) {
        const byNumber = tableNumberCollator.compare(aNumber, bNumber)
        if (byNumber !== 0) return byNumber
      } else if (aNumber && !bNumber) {
        return -1
      } else if (!aNumber && bNumber) {
        return 1
      }

      return tableNumberCollator.compare(a.name || '', b.name || '')
    })
  const visibleTableIds = new Set(tables.map((table) => table.id))

  const bookings = (bookingsResult.data || [])
  const eventIds = Array.from(
    new Set(
      bookings
        .map((booking) => (typeof booking.event_id === 'string' ? booking.event_id : null))
        .filter((value): value is string => Boolean(value))
    )
  )
  const bookingIds = bookings.map((booking) => booking.id)
  const scheduleStartIso = fromZonedTime(`${date}T00:00:00`, 'Europe/London').toISOString()
  const scheduleEndIso = fromZonedTime(`${shiftIsoDate(date, 1)}T06:00:00`, 'Europe/London').toISOString()

  // Guests whose own seat records an allergy raise the booking's Allergy marker (spec section 3.5).
  // Never rejects: a failed read is logged and only loses that marker.
  const seatAllergyIdsPromise = loadSeatAllergyBookingIds(bookingIds)
  // Deposit still held after refunds, for the till (deposit_held_gbp). Never rejects.
  const depositRefundsPromise = loadCompletedDepositRefundsGbp(bookingIds)

  // Repeating events that night ("Ladies Darts Night, 7pm to 10pm"), so staff know the room is in
  // use. They hold no tables. A failed read is logged and leaves the line out.
  // Read with the service client: the FOH login has no events permission, and the route has
  // already checked FOH access.
  const repeatingEventsPromise = (async () => {
    const occurrences = await loadSeriesOccurrencesInRange(date, date, createAdminClient())
    return occurrences.map((o) => describeOccurrenceLine(o.name, o))
  })()
    .catch((error: unknown) => {
      logger.error('FOH schedule could not load repeating events', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { date },
      })
      return [] as string[]
    })

  // Run follow-up queries in parallel (they only depend on the initial results, not each other)
  const [eventsResult, assignmentsResult, privateBookingsResult, communalAllocationsResult, standingBookingsResult, guestChangesResult, dayLoadResult] = await Promise.all([
    eventIds.length > 0
      ? supabase.from('events').select('id, name').in('id', eventIds)
      : { data: [], error: null },
    bookingIds.length > 0
      ? supabase.from('booking_table_assignments')
          .select('table_booking_id, table_id, start_datetime, end_datetime')
          .in('table_booking_id', bookingIds)
      : { data: [], error: null },
    // The tables each private hire takes off sale, and when, from the database: the same list the
    // booking engine refuses tables from (BK-159), so the screen cannot show a table free that a
    // booking would be refused. Service-role only, so the admin client, after the FOH check above.
    loadPrivateHireTableBlocks(scheduleStartIso, scheduleEndIso),
    supabase.from('event_communal_seat_allocations')
      .select(`
        id,
        event_id,
        event_booking_id,
        table_id,
        seats,
        start_datetime,
        end_datetime,
        booking:bookings!event_communal_seat_allocations_event_booking_id_fkey(
          id,
          customer_id,
          seats,
          status,
          event_seating_type,
          hold_expires_at,
          customer:customers!bookings_customer_id_fkey(first_name,last_name),
          event:events!bookings_event_id_fkey(id,name)
        )
      `)
      .lt('start_datetime', scheduleEndIso)
      .gt('end_datetime', scheduleStartIso),
    supabase.from('bookings')
      .select(`
        id,
        event_id,
        seats,
        status,
        event_seating_type,
        hold_expires_at,
        created_at,
        customer:customers!bookings_customer_id_fkey(first_name,last_name),
        event:events!inner(id,name,date,start_datetime,time,end_time,duration_minutes)
      `)
      .eq('event_seating_type', 'standing')
      .eq('event.date', date)
      .in('status', ['confirmed', 'pending_payment']),
    // A guest's own party-size change through their manage link, so the floor sees the guest made
    // it (BK-091). Newest first: the first row per booking is the latest change.
    bookingIds.length > 0
      ? supabase.from('audit_logs')
          .select('resource_id, created_at, additional_info')
          .eq('resource_type', 'table_booking')
          .eq('operation_type', 'table_booking.party_size_changed_by_guest')
          .in('resource_id', bookingIds)
          .order('created_at', { ascending: false })
      : { data: [], error: null },
    // Who is in tonight, counted the same way as the dashboard, calendar and rota (BK-075).
    loadFohDayLoad(date),
  ])

  const seatAllergyIds = await seatAllergyIdsPromise
  const depositRefunds = await depositRefundsPromise

  // A marker that cannot be read is left off rather than failing the floor plan.
  const guestPartySizeChangeByBooking = new Map<string, { at: string; from: number | null; to: number | null }>()
  if (guestChangesResult.error) {
    logger.error('FOH schedule could not read guest party-size changes', {
      error: new Error(String((guestChangesResult.error as { message?: unknown })?.message ?? guestChangesResult.error)),
      metadata: { date },
    })
  } else {
    for (const row of (guestChangesResult.data || []) as Array<{ resource_id: string | null; created_at: string; additional_info: Record<string, unknown> | null }>) {
      if (!row.resource_id || guestPartySizeChangeByBooking.has(row.resource_id)) continue
      const info = row.additional_info ?? {}
      const from = Number(info.previousPartySize)
      const to = Number(info.newPartySize)
      guestPartySizeChangeByBooking.set(row.resource_id, {
        at: row.created_at,
        from: Number.isFinite(from) ? from : null,
        to: Number.isFinite(to) ? to : null,
      })
    }
  }

  const eventNameById = new Map<string, string>()
  if (eventsResult.error) {
    warn('event_names', eventsResult.error)
  } else {
    for (const row of (eventsResult.data || [])) {
      if (typeof row?.id === 'string' && typeof row?.name === 'string' && row.name.trim().length > 0) {
        eventNameById.set(row.id, row.name.trim())
      }
    }
  }

  if (assignmentsResult.error) {
    return NextResponse.json({ error: 'Failed to load table assignments' }, { status: 500 })
  }

  // A failed read draws those seats and guests as absent, so it is reported, never dropped
  // silently (BK-179).
  if (communalAllocationsResult.error) warn('communal_event_seats', communalAllocationsResult.error)
  if (standingBookingsResult.error) warn('standing_event_guests', standingBookingsResult.error)
  const communalRows = communalAllocationsResult.error ? [] : communalAllocationsResult.data || []
  const standingRows = standingBookingsResult.error ? [] : standingBookingsResult.data || []

  const assignmentsByBooking = new Map<string, any[]>()
  for (const row of (assignmentsResult.data || [])) {
    const current = assignmentsByBooking.get(row.table_booking_id) || []
    current.push(row)
    assignmentsByBooking.set(row.table_booking_id, current)
  }

  const privateBlocksByTableId = new Map<string, PrivateBlockForTable['block'][]>()
  // When the hires cannot be read the screen says so (BK-159): it used to draw no blocks at all,
  // which looked like a night with every table free.
  const privateHiresUnavailable = Boolean(privateBookingsResult.error)
  if (privateBookingsResult.error) warn('private_hires', privateBookingsResult.error)
  for (const block of privateBookingsResult.blocks) {
    if (!visibleTableIds.has(block.table_id)) continue
    const privateBooking = block.booking
    const guestName = buildPrivateBookingGuestName(privateBooking)
    const bookingReference = `PB-${String(privateBooking.id).slice(0, 8).toUpperCase()}`
    const noteParts = ['Private booking']
    if (privateBooking.event_type) {
      noteParts.push(String(privateBooking.event_type))
    }

    const current = privateBlocksByTableId.get(block.table_id) || []
    current.push({
      id: `private-${privateBooking.id}-${block.table_id}`,
      booking_reference: bookingReference,
      guest_name: guestName,
      booking_time: normalizeClock(privateBooking.start_time) || '00:00',
      // The hire's own guest count, so FOH can see the size of the party (BK-007).
      party_size: typeof privateBooking.guest_count === 'number' ? privateBooking.guest_count : null,
      booking_type: 'private' as const,
      booking_purpose: 'private_hire' as const,
      status: 'private_block' as const,
      notes: noteParts.join(' · '),
      seated_at: null,
      left_at: null,
      no_show_at: null,
      assigned_table_ids: [block.table_id],
      assignment_count: 1,
      // Including the time to set up and clear down, and the turnaround either side.
      start_datetime: block.blocked_from,
      end_datetime: block.blocked_until,
      is_private_block: true as const,
      private_booking_id: privateBooking.id,
      high_chair_count: 0,
      is_outside_seating: false,
      requires_accessible_table: false,
      table_pinned: false
    })
    privateBlocksByTableId.set(block.table_id, current)
  }

  const tableCapacityById = new Map<string, number>()
  for (const table of tables) {
    tableCapacityById.set(table.id, Math.max(0, Number(table.capacity || 0)))
  }
  const communalBookingsByTableId = new Map<string, any[]>()
  const communalGroupsByTableEvent = new Map<string, {
    eventId: string
    tableId: string
    eventName: string
    startDatetime: string
    endDatetime: string
    seats: number
    bookingIds: Set<string>
    hasConfirmed: boolean
    holdExpiresAt: string | null
  }>()

  for (const allocation of communalRows as any[]) {
    const booking = Array.isArray(allocation?.booking) ? allocation.booking[0] : allocation?.booking
    if (!isActiveEventBookingForCapacity(booking)) continue
    if (booking?.event_seating_type !== 'seated') continue
    if (!visibleTableIds.has(allocation.table_id)) continue

    const eventRow = Array.isArray(booking?.event) ? booking.event[0] : booking?.event
    const eventName = eventRow?.name || 'Event'
    const eventId = typeof allocation.event_id === 'string' ? allocation.event_id : String(booking?.event_id || '')
    if (!eventId) continue

    const key = `${eventId}:${allocation.table_id}`
    const current = communalGroupsByTableEvent.get(key)
    const seats = Math.max(0, Number(allocation.seats || 0))
    if (current) {
      current.seats += seats
      current.bookingIds.add(String(allocation.event_booking_id))
      current.hasConfirmed = current.hasConfirmed || booking?.status === 'confirmed'
      if (!current.holdExpiresAt && typeof booking?.hold_expires_at === 'string') {
        current.holdExpiresAt = booking.hold_expires_at
      }
      if (String(allocation.start_datetime || '') < current.startDatetime) {
        current.startDatetime = allocation.start_datetime
      }
      if (String(allocation.end_datetime || '') > current.endDatetime) {
        current.endDatetime = allocation.end_datetime
      }
    } else {
      communalGroupsByTableEvent.set(key, {
        eventId,
        tableId: allocation.table_id,
        eventName,
        startDatetime: allocation.start_datetime,
        endDatetime: allocation.end_datetime,
        seats,
        bookingIds: new Set([String(allocation.event_booking_id)]),
        hasConfirmed: booking?.status === 'confirmed',
        holdExpiresAt: typeof booking?.hold_expires_at === 'string' ? booking.hold_expires_at : null
      })
    }
  }

  for (const group of communalGroupsByTableEvent.values()) {
    const capacity = tableCapacityById.get(group.tableId) || null
    const freeSeats = capacity ? Math.max(0, capacity - group.seats) : null
    const capacityLabel = capacity
      ? `${group.seats}/${capacity} seats used${freeSeats && freeSeats > 0 ? ` · ${freeSeats} free` : ''}`
      : `${group.seats} seats used`
    const notes = [
      `Event: ${group.eventName}`,
      'Communal seating',
      capacityLabel,
      `${group.bookingIds.size} booking${group.bookingIds.size === 1 ? '' : 's'}`
    ].join(' · ')

    const block = {
      id: `communal-event-${group.eventId}-${group.tableId}`,
      booking_reference: `EV-${String(group.eventId).slice(0, 8).toUpperCase()}`,
      guest_name: group.eventName,
      event_name: group.eventName,
      booking_time: formatLondonClockFromIso(group.startDatetime),
      party_size: group.seats,
      booking_type: 'event',
      booking_purpose: 'event',
      status: group.hasConfirmed ? 'confirmed' : 'pending_payment',
      payment_status: null,
      payment_method: null,
      deposit_amount: null,
      deposit_amount_locked: null,
      deposit_held_gbp: null,
      hold_expires_at: group.holdExpiresAt,
      notes,
      seated_at: null,
      left_at: null,
      no_show_at: null,
      assigned_table_ids: [group.tableId],
      assignment_count: 1,
      start_datetime: group.startDatetime,
      end_datetime: group.endDatetime,
      is_private_block: false,
      event_seating_type: 'seated',
      capacity_label: capacityLabel,
      is_communal_event_block: true,
      high_chair_count: 0,
      is_outside_seating: false,
      requires_accessible_table: false,
      table_pinned: false
    }

    const current = communalBookingsByTableId.get(group.tableId) || []
    current.push(block)
    communalBookingsByTableId.set(group.tableId, current)
  }

  const lanes = tables.map((table) => {
    const tableBookings = bookings
      .filter((booking) => {
        // Outside bookings hold no indoor table — never draw them on a lane, even if a
        // stray assignment row existed (the create RPC and move guards prevent that).
        if (booking.is_outside_seating === true) return false
        const assignments = assignmentsByBooking.get(booking.id) || []
        return assignments.some((row) => row.table_id === table.id)
      })
      .map((booking) => {
        const assignments = assignmentsByBooking.get(booking.id) || []
        const visibleAssignments = assignments.filter((row) => visibleTableIds.has(row.table_id))
        const assignment = visibleAssignments.find((row) => row.table_id === table.id) || null
        const eventName = booking.event_id ? eventNameById.get(booking.event_id) || null : null
        const derivedBookingType = booking.event_id ? 'event' : booking.booking_type
        const derivedBookingPurpose = booking.event_id ? 'event' : booking.booking_purpose
        const combinedNotes =
          booking.event_id && eventName
            ? [booking.special_requirements || null, `Event: ${eventName}`]
                .filter((part) => typeof part === 'string' && part.trim().length > 0)
                .join(' · ')
            : booking.special_requirements || null
        return {
          id: booking.id,
          booking_reference: booking.booking_reference,
          guest_name: buildGuestName(booking.customer),
          guest_phone: buildGuestPhone(booking.customer),
          booking_time: booking.booking_time,
          party_size: booking.party_size,
          deposit_waived: booking.deposit_waived ?? false,
          booking_type: derivedBookingType,
          booking_purpose: derivedBookingPurpose,
          status: booking.status,
          payment_status: booking.payment_status || null,
          payment_method: booking.payment_method || null,
          deposit_amount: booking.deposit_amount ?? null,
          deposit_amount_locked: booking.deposit_amount_locked ?? null,
          deposit_held_gbp: depositHeldFromRefunds(booking, depositRefunds),
          hold_expires_at: booking.hold_expires_at || null,
          notes: combinedNotes || null,
          // The guest's own notes, without the event label, for the Allergy and Note marker and the
          // notes editor (BK-052).
          special_requirements: booking.special_requirements || null,
          seated_at: booking.seated_at || null,
          left_at: booking.left_at || null,
          no_show_at: booking.no_show_at || null,
          assigned_table_ids: visibleAssignments.map((row) => row.table_id),
          assignment_count: visibleAssignments.length,
          start_datetime: assignment?.start_datetime || booking.start_datetime || null,
          end_datetime: assignment?.end_datetime || booking.end_datetime || null,
          is_private_block: false,
          high_chair_count: booking.high_chair_count ?? 0,
          is_outside_seating: booking.is_outside_seating ?? false,
          requires_accessible_table: booking.requires_accessible_table ?? false,
          table_pinned: booking.table_pinned === true,
          christmas_course_counts: Array.isArray(booking.christmas_course_counts) ? booking.christmas_course_counts : null,
          guest_party_size_change: guestPartySizeChangeByBooking.get(booking.id) ?? null,
          // The guest tapped 'confirm' on the day-before text (BK-094).
          guest_confirmed_at: typeof booking.guest_confirmed_at === 'string' ? booking.guest_confirmed_at : null,
          // Guest requirements the floor needs before they walk to the table.
          // These are columns the booking forms already write to, but nothing on
          // the FOH screen read them, so an allergy could only be discovered by
          // opening the booking in the back office.
          allergies: Array.isArray(booking.allergies) ? booking.allergies : [],
          guest_allergies: seatAllergyIds.has(booking.id),
          dietary_requirements: Array.isArray(booking.dietary_requirements)
            ? booking.dietary_requirements
            : [],
          celebration_type: booking.celebration_type || null,
          internal_notes: booking.internal_notes || null
        }
      })

    const privateBlocks = privateBlocksByTableId.get(table.id) || []
    const communalBlocks = communalBookingsByTableId.get(table.id) || []
    const combinedBookings = [...tableBookings, ...privateBlocks, ...communalBlocks].sort((a, b) =>
      (a.start_datetime || '').localeCompare(b.start_datetime || '')
    )

    return {
      table_id: table.id,
      table_name: table.name,
      table_number: table.table_number,
      capacity: table.capacity,
      area_id: table.area_id,
      area: table.area,
      is_bookable: table.is_bookable,
      bookings: combinedBookings
    }
  })

  const untabledBookings = bookings
    .filter((booking) => {
      // Outside bookings always count as untabled so they reach outside_bookings.
      if (booking.is_outside_seating === true) {
        return true
      }
      const assignments = assignmentsByBooking.get(booking.id)
      if (!assignments || assignments.length === 0) {
        return true
      }
      const hasVisibleAssignment = assignments.some((row) => visibleTableIds.has(row.table_id))
      return !hasVisibleAssignment
    })
    .map((booking) => ({
      event_name: booking.event_id ? eventNameById.get(booking.event_id) || null : null,
      id: booking.id,
      booking_reference: booking.booking_reference,
      guest_name: buildGuestName(booking.customer),
      guest_phone: buildGuestPhone(booking.customer),
      booking_time: booking.booking_time,
      party_size: booking.party_size,
      deposit_waived: booking.deposit_waived ?? false,
      booking_type: booking.event_id ? 'event' : booking.booking_type,
      booking_purpose: booking.event_id ? 'event' : booking.booking_purpose,
      status: booking.status,
      payment_status: booking.payment_status || null,
      payment_method: booking.payment_method || null,
      deposit_amount: booking.deposit_amount ?? null,
      deposit_amount_locked: booking.deposit_amount_locked ?? null,
      deposit_held_gbp: depositHeldFromRefunds(booking, depositRefunds),
      hold_expires_at: booking.hold_expires_at || null,
      notes:
        booking.event_id && eventNameById.get(booking.event_id)
          ? [booking.special_requirements || null, `Event: ${eventNameById.get(booking.event_id)}`]
              .filter((part: string | null) => typeof part === 'string' && part.trim().length > 0)
              .join(' · ')
          : booking.special_requirements || null,
      special_requirements: booking.special_requirements || null,
      seated_at: booking.seated_at || null,
      left_at: booking.left_at || null,
      no_show_at: booking.no_show_at || null,
      start_datetime: booking.start_datetime || null,
      end_datetime: booking.end_datetime || null,
      is_private_block: false,
      high_chair_count: booking.high_chair_count ?? 0,
      is_outside_seating: booking.is_outside_seating ?? false,
      requires_accessible_table: booking.requires_accessible_table ?? false,
          table_pinned: booking.table_pinned === true,
      christmas_course_counts: Array.isArray(booking.christmas_course_counts) ? booking.christmas_course_counts : null,
      guest_party_size_change: guestPartySizeChangeByBooking.get(booking.id) ?? null,
      guest_confirmed_at: typeof booking.guest_confirmed_at === 'string' ? booking.guest_confirmed_at : null,
      guest_allergies: seatAllergyIds.has(booking.id)
    }))

  // Outside bookings hold no table assignment, so they land in the untabled bucket.
  // They are returned as their own `outside_bookings` list (rendered as cards by the
  // Outside view toggle, not as a virtual swimlane — two overlapping outside bookings
  // would otherwise draw on top of each other in a single lane). Genuinely-untabled
  // indoor bookings stay in unassigned_bookings.
  // Sort key: `start_datetime` is a UTC timestamptz while `booking_time` is London-local,
  // so the two can never be string-compared (they disagree by the BST offset). Normalise
  // both to epoch ms off the raw rows, which still carry booking_date.
  const outsideSortMsById = new Map<string, number>()
  for (const row of bookings as any[]) {
    const fromStart = row.start_datetime ? Date.parse(row.start_datetime) : Number.NaN
    if (!Number.isNaN(fromStart)) {
      outsideSortMsById.set(row.id, fromStart)
      continue
    }
    if (row.booking_date && row.booking_time) {
      const zoned = fromZonedTime(`${row.booking_date}T${row.booking_time}`, 'Europe/London').getTime()
      if (!Number.isNaN(zoned)) {
        outsideSortMsById.set(row.id, zoned)
        continue
      }
    }
    outsideSortMsById.set(row.id, Number.POSITIVE_INFINITY) // unknown time sorts last
  }

  const outsideBookings = untabledBookings
    .filter((booking) => booking.is_outside_seating === true)
    .sort((a, b) => {
      const msA = outsideSortMsById.get(a.id) ?? Number.POSITIVE_INFINITY
      const msB = outsideSortMsById.get(b.id) ?? Number.POSITIVE_INFINITY
      if (msA !== msB) return msA < msB ? -1 : 1
      return a.id.localeCompare(b.id) // stable tie-break, incl. both-unknown
    })
  const unassignedBookings = untabledBookings.filter((booking) => booking.is_outside_seating !== true)

  const standingEventBookings = (standingRows as any[])
    .filter((booking) => isActiveEventBookingForCapacity(booking))
    .map((booking) => {
      const eventRow = Array.isArray(booking.event) ? booking.event[0] : booking.event
      const eventName = eventRow?.name || 'Event'
      const startIso =
        eventRow?.start_datetime ||
        (eventRow?.date && eventRow?.time
          ? toLondonIso(eventRow.date, eventRow.time, '19:00')
          : null)
      const durationMinutes =
        typeof eventRow?.duration_minutes === 'number' && eventRow.duration_minutes > 0
          ? eventRow.duration_minutes
          : 180
      const startMs = startIso ? Date.parse(startIso) : Number.NaN
      const endIso = Number.isFinite(startMs)
        ? new Date(startMs + durationMinutes * 60 * 1000).toISOString()
        : null

      return {
        event_name: eventName,
        id: `standing-${booking.id}`,
        booking_reference: `EV-${String(booking.id).slice(0, 8).toUpperCase()}`,
        guest_name: buildGuestName(booking.customer),
        booking_time: formatLondonClockFromIso(startIso),
        party_size: booking.seats,
        deposit_waived: false,
        booking_type: 'event',
        booking_purpose: 'event',
        status: booking.status,
        payment_status: null,
        payment_method: null,
        deposit_amount: null,
        deposit_amount_locked: null,
        deposit_held_gbp: null,
        hold_expires_at: booking.hold_expires_at || null,
        notes: `Event: ${eventName} · Standing`,
        seated_at: null,
        left_at: null,
        no_show_at: null,
        start_datetime: startIso,
        end_datetime: endIso,
        is_private_block: false,
        event_seating_type: 'standing',
        high_chair_count: 0,
        is_outside_seating: false,
        requires_accessible_table: false,
        table_pinned: false
      }
    })

  // No-shows are listed only while the day they happened is the day being worked.
  const noShowRows = date === tradingDayNow.date ? await loadNoShowRows(supabase, date) : []
  const noShowBookings = noShowRows.map((booking) => ({
    id: booking.id,
    booking_reference: booking.booking_reference,
    guest_name: buildGuestName(booking.customer),
    guest_phone: buildGuestPhone(booking.customer),
    booking_time: booking.booking_time,
    party_size: booking.party_size,
    booking_type: booking.booking_type ?? null,
    // The table half of an event booking is put back from the event (BK-074).
    booking_purpose: booking.event_booking_id ? 'event' : null,
    status: booking.status,
    notes: null,
    no_show_at: booking.no_show_at || null,
    start_datetime: booking.start_datetime || null,
    end_datetime: booking.end_datetime || null,
  }))

  return NextResponse.json({
    success: true,
    data: {
      date,
      service_window: serviceWindow,
      trading_day_now: { date: tradingDayNow.date, until: tradingDayNow.until.toISOString() },
      lanes,
      unassigned_bookings: [...unassignedBookings, ...standingEventBookings],
      outside_bookings: outsideBookings,
      no_show_bookings: noShowBookings,
      private_hires_unavailable: privateHiresUnavailable,
      load_warnings: loadWarnings,
      day_load: dayLoadResult,
      repeating_events: await repeatingEventsPromise,
    }
  })
}
