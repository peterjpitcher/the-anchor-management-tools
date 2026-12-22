/**
 * The `events` columns the public events routes read, in place of `select('*')`.
 *
 * Each list is exactly what the route maps into its response, including what the shared
 * helpers read from the row: eventToSchema (src/lib/api/schema.ts), buildEventImageFields and
 * buildEventImageList (eventImageFields.ts), the pricing helpers (src/lib/events/pricing.ts),
 * onlineBookingClosedReason (bookable.ts), requiresGuestDetails (booking-questions.ts) and the
 * ticket type price (ticket-types.ts). A column left off a list reads as undefined and silently
 * changes what the website is sent, so tests/api/eventsSelectedColumns.test.ts checks that each
 * route answers exactly as it does with every column.
 *
 * Kept as plain string literals so the Supabase client can still type the rows it returns.
 */

/** What eventToSchema reads, with the image and pricing helpers it calls. */
export const EVENT_SCHEMA_COLUMNS =
  'id, slug, name, date, time, end_time, start_datetime, event_status, booking_url, short_description, long_description, performer_name, performer_type, promo_video_url, highlight_video_urls, duration_minutes, doors_time, keywords, is_free, created_at, accessibility_notes, cancellation_policy, hero_image_url, landscape_image_url, social_image_url, gallery_image_urls, payment_mode, price, price_per_seat, online_discount_type, online_discount_value, online_discount_ends_at' as const

/** GET /api/events/today: the schema fields only. */
export const EVENT_TODAY_COLUMNS = EVENT_SCHEMA_COLUMNS

/** GET /api/events: the schema fields plus what the list maps itself. */
export const EVENT_LIST_COLUMNS =
  `${EVENT_SCHEMA_COLUMNS}, category_id, highlights, booking_mode, booking_questions, collect_guest_details, primary_keywords, secondary_keywords, local_seo_keywords, image_alt_text, thumbnail_image_url, poster_image_url, social_copy_whatsapp, previous_event_summary, attendance_note, bookings_enabled, booking_cutoff_at, booking_open` as const

/** GET /api/events/{id}: the list fields plus the detail-only ones. */
export const EVENT_DETAIL_COLUMNS =
  `${EVENT_LIST_COLUMNS}, brief, event_type, last_entry_time, meta_title, meta_description` as const
