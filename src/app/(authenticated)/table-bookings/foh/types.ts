import type { BookingQuestion } from '@/lib/events/booking-questions'
import type { DayLoad } from '@/services/day-load'

export type FohBooking = {
  id: string
  booking_reference: string | null
  guest_name?: string | null
  /** The guest's phone number, so staff can ring a party that is late. Staff only. */
  guest_phone?: string | null
  event_name?: string | null
  booking_time: string
  party_size: number | null
  booking_type: string | null
  booking_purpose: string | null
  status: string | null
  payment_status?: string | null
  payment_method?: string | null
  deposit_amount?: number | null
  deposit_amount_locked?: number | null
  /** Deposit still held after completed refunds, in pounds; null when none is held or unknown. Read by the till. */
  deposit_held_gbp?: number | null
  hold_expires_at?: string | null
  notes: string | null
  /** The guest's own notes, without the event label that `notes` may carry (BK-052). */
  special_requirements?: string | null
  seated_at?: string | null
  left_at?: string | null
  no_show_at?: string | null
  start_datetime?: string | null
  end_datetime?: string | null
  assignment_count?: number | null
  assigned_table_ids?: string[]
  is_private_block?: boolean
  private_booking_id?: string | null
  deposit_waived?: boolean | null
  event_seating_type?: 'seated' | 'standing' | null
  capacity_label?: string | null
  is_communal_event_block?: boolean
  high_chair_count?: number
  is_outside_seating?: boolean
  requires_accessible_table?: boolean
  /** Staff have locked this booking to its table: the system never moves it. */
  table_pinned?: boolean
  /** Christmas only: 1, 2 or 3 courses per guest, seat 1 first; null when none were recorded. */
  christmas_course_counts?: number[] | null
  /** The latest party-size change the guest made through their manage link (BK-091). */
  guest_party_size_change?: { at: string; from: number | null; to: number | null } | null
  /** When the guest tapped 'confirm' on the day-before text, or null (BK-094). */
  guest_confirmed_at?: string | null
  // Guest requirements. Optional because private-hire and communal blocks are
  // synthesised rows with no underlying booking to read them from.
  allergies?: string[]
  /** True when a guest's own seat records an allergy (the food link question): raises the Allergy marker. */
  guest_allergies?: boolean
  dietary_requirements?: string[]
  celebration_type?: string | null
  internal_notes?: string | null
}

export type FohLane = {
  table_id: string
  table_name: string
  table_number?: string | null
  capacity: number | null
  area_id?: string | null
  area: string | null
  is_bookable?: boolean
  bookings: FohBooking[]
  high_chair_count?: number
  is_outside_seating?: boolean
}

export type ServiceWindow = {
  start_time: string
  end_time: string
  end_next_day: boolean
  kitchen_start_time?: string | null
  kitchen_end_time?: string | null
  kitchen_end_next_day?: boolean
  kitchen_closed?: boolean
  source: string
}

export type FohScheduleResponse = {
  success: boolean
  data?: {
    date: string
    service_window: ServiceWindow
    // The service date in force when this was served (the night before, from midnight until an
    // after-midnight close) and the instant that stops being true. Optional so older fixtures
    // keep compiling; without it the screen falls back to the calendar date.
    trading_day_now?: { date: string; until: string }
    lanes: FohLane[]
    unassigned_bookings: FohBooking[]
    // Outside bookings (no physical table) — rendered as cards via the Outside view
    // toggle. Optional so existing schedule fixtures keep compiling; consumers read `?? []`.
    outside_bookings?: FohBooking[]
    // No-shows for the day being worked only, kept apart from the lanes and listed greyed with
    // 'Undo no-show'. Optional so existing fixtures keep compiling.
    no_show_bookings?: FohBooking[]
    // True when private hires could not be read, so their tables are not drawn as blocked
    // (BK-159). Optional so existing fixtures keep compiling.
    private_hires_unavailable?: boolean
    // Parts of the floor that could not be loaded and are drawn as empty (BK-179). Optional so
    // existing fixtures keep compiling.
    load_warnings?: Array<'private_hires' | 'event_names' | 'communal_event_seats' | 'standing_event_guests' | 'table_areas'>
    // Who is in that day, counted as every other screen counts it (BK-075); null when it could
    // not be read. Optional so existing fixtures keep compiling.
    day_load?: DayLoad | null
    // Repeating events that night, one line each ("Ladies Darts Night, 7pm to 10pm"). They hold
    // no tables. Optional so existing fixtures keep compiling.
    repeating_events?: string[]
  }
  error?: string
}

export type FohViewMode = 'inside' | 'outside'
/** How much of the day the timeline draws: the whole opening window, or about five hours around now. */
export type FohTimelineZoom = 'day' | 'now'

export type FohCreateBookingResponse = {
  success: boolean
  data?: {
    /** Sent only when Christmas courses were sent; false means the booking exists without them. */
    christmas_courses_saved?: boolean
    /** False when a confirmation was due and none reached the guest (BK-162). */
    notification_sent?: boolean | null
    /** Sent only when allergies were sent; false means the booking exists without them. */
    allergies_saved?: boolean
    state: 'confirmed' | 'pending_payment' | 'blocked'
    table_booking_id: string | null
    booking_reference: string | null
    reason: string | null
    blocked_reason:
      | 'outside_hours'
      | 'cut_off'
      | 'no_table'
      | 'private_booking_blocked'
      | 'too_large_party'
      | 'customer_conflict'
      | 'in_past'
      | 'slot_full'
      | 'blocked'
      | null
    next_step_url: string | null
    hold_expires_at: string | null
    table_name: string | null
    sunday_preorder_state?:
      | 'not_applicable'
      | 'captured'
      | 'capture_blocked'
      | 'link_sent'
      | 'link_not_sent'
    sunday_preorder_reason?: string | null
    high_chairs_granted?: number
    is_outside_seating?: boolean
    /** A Christmas party seated across tables that are not joined: staff move them together. */
    tables_unjoined?: boolean
  }
  error?: string
  code?: string
  refresh_required?: boolean
}

export type FohCreateEventBookingResponse = {
  success: boolean
  data?: {
    state: 'confirmed' | 'pending_payment' | 'full_with_waitlist_option' | 'blocked'
    booking_id: string | null
    reason: string | null
    seats_remaining: number | null
    next_step_url: string | null
    manage_booking_url: string | null
    event_name: string | null
    payment_mode: 'free' | 'cash_only' | 'prepaid' | null
    booking_mode: 'table' | 'general' | 'mixed' | 'communal' | null
    event_seating_type: 'seated' | 'standing' | null
    seated_remaining: number | null
    standing_remaining: number | null
    total_remaining: number | null
    table_booking_id: string | null
    table_name: string | null
    /** False when a confirmation was due and none reached the guest (BK-162). */
    notification_sent?: boolean | null
    details_to_follow?: boolean
  }
  error?: string
  code?: string
  refresh_required?: boolean
}

export type FohEventOption = {
  id: string
  name: string
  date: string
  time: string | null
  start_datetime: string | null
  end_datetime: string | null
  payment_mode: 'free' | 'cash_only' | 'prepaid' | null
  price_per_seat: number | null
  capacity: number | null
  seated_capacity: number | null
  standing_capacity: number | null
  seats_remaining: number | null
  seated_remaining: number | null
  standing_remaining: number | null
  total_remaining: number | null
  is_full: boolean
  booking_mode: 'table' | 'general' | 'mixed' | 'communal'
  /** The event's guest questions (BK-011). Absent from an older server. */
  booking_questions?: BookingQuestion[]
  /** Every ticket should carry guest details; any may follow later (BK-014, D5). */
  guest_details_required?: boolean
  /** Ticket types to choose from, when the event offers more than one (BK-141). */
  ticket_types?: Array<{ id: string; name: string; price: number }>
}

export type FohUpcomingEvent = {
  id: string
  name: string
  date: string
  time: string | null
  start_datetime: string | null
}

export type FohUpcomingEventsResponse = {
  success: boolean
  data?: FohUpcomingEvent[]
  error?: string
}

export type FohMoveTableOption = {
  id: string
  table_ids?: string[]
  name: string
  table_number?: string | null
  capacity?: number | null
}

export type FohMoveTableAvailabilityResponse = {
  success?: boolean
  error?: string
  data?: {
    booking_id: string
    assigned_table_ids?: string[]
    tables: FohMoveTableOption[]
  }
}

export type FohCustomerSearchResult = {
  id: string
  first_name: string | null
  last_name: string | null
  full_name: string
  mobile_number: string | null
  mobile_e164: string | null
  display_phone: string | null
}

export type TimelineRange = {
  startMin: number
  endMin: number
  ticks: number[]
}

export type SelectedBookingContext = {
  booking: FohBooking
  laneTableId: string | null
  laneTableName: string | null
}

export type FohStyleVariant = 'default' | 'manager_kiosk'
export type FohCreateMode = 'booking' | 'walk_in' | 'management'
export type WalkInBookingPurpose = 'food' | 'drinks' | 'event'

export type WalkInTargetTable = {
  id: string
  name: string
}

export type BookingVisualState =
  | 'private_block'
  | 'pending_payment'
  | 'confirmed'
  | 'seated'
  | 'left'
  | 'no_show'
  | 'cancelled'
  | 'completed'
  | 'visited_waiting_for_review'
  | 'review_clicked'
  | 'unknown'

/** A booking found on any date by reference or phone (`GET /api/foh/booking-lookup`). */
export type FohBookingLookupResult = {
  id: string
  booking_reference: string | null
  booking_date: string
  booking_time: string | null
  party_size: number | null
  status: string | null
  guest_name: string | null
}
