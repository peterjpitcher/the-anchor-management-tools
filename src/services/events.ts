import { attachEventCapacity } from '@/lib/events/capacity'
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { settleWrite } from '@/lib/supabase/settle-write';
import { getTodayIsoDate, toLocalIsoDate } from '@/lib/dateUtils';
import { generateEventMarketingLinks } from '@/app/actions/event-marketing-links';
import { z } from 'zod';
import { sendSMS } from '@/lib/twilio';
import { buildEventCancelledSms, buildRefundNote } from '@/lib/sms/templates';
import { processEventRefund, type EventRefundResult } from '@/lib/events/manage-booking';
import { alertEventPaymentNeedsAPerson } from '@/lib/events/payment-alerts';
import { alertMoneyNeedsAPerson, formatPounds } from '@/lib/money-alerts';
import { sendEventBookingCancelledEmail } from '@/lib/email/event-ticket-emails';
import { logger } from '@/lib/logger';
import { normalizeEventPricingFields, resolveEventPriceAmount } from '@/lib/events/pricing';
import { formatEventWhenCompactLondon, resolveEventStartIso } from '@/lib/events/event-when';
import { buildEventBookingStats } from '@/lib/events/stats';
import type { CalendarEventRow } from '@/lib/events/calendar-events';
import { fetchAllRows } from '@/lib/supabase/paged-read';
import {
  AUDITED_EVENT_FIELDS,
  assessEventChange,
  EMPTY_EVENT_BOOKING_IMPACT,
  EVENT_PAYMENT_MODE_LOCKED_MESSAGE,
  describeSeatedMoveRefusal,
  isSeatedBookingMode,
  loadEventBookingImpact,
  type EventBookingImpact,
  type EventChangeSnapshot,
  type EventPaymentModeValue,
} from '@/lib/events/event-change-guard';
import { resolveEventPaymentMode } from '@/lib/events/pricing';
import { ACCESSIBILITY_NOTES_MAX_LENGTH } from '@/lib/events/field-limits';

// Waitlist rows still open when an event is cancelled. These must be values the tables' status
// checks allow (supabase/migrations/20260420000003_bookings_v05_foundations.sql): the cascade
// used to filter on 'pending' and 'active', which neither table can hold, so it matched nothing
// and queued entries and sent offers outlived a cancelled event.
export const OPEN_WAITLIST_ENTRY_STATUSES = ['queued', 'offered'] as const;
export const OPEN_WAITLIST_OFFER_STATUSES = ['sent'] as const;

function sanitizeEventSearchTerm(value: string): string {
  return value
    .replace(/[,%_()"'\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function getSupabaseErrorMessage(error: unknown): string {
  if (!error) return 'Unknown database error';
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * An event edit that would change something for guests already booked. The action returns the
 * lines to the drawer, which shows them in a confirm dialog and saves again once a manager agrees
 * (BK-026, BK-036).
 */
export class EventChangeNeedsConfirmationError extends Error {
  constructor(public readonly confirmations: string[], public readonly impact: EventBookingImpact) {
    super('Confirm this change before it is saved.')
    this.name = 'EventChangeNeedsConfirmationError'
  }
}

/** An event edit that may not be made at all, with the reason staff are shown. */
export class EventChangeBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EventChangeBlockedError'
  }
}

export type UpdateEventOptions = {
  /** A manager has read and confirmed the summary of who the change affects. */
  confirmedChanges?: boolean
  /** Set only by the Cancel event and Postpone event actions, which confirm first (D8). */
  lifecycleAction?: boolean
}

export type CreateEventInput = {
  name: string;
  date: string;
  time: string;
  capacity?: number | null;
  seated_capacity?: number | null;
  standing_capacity?: number | null;
  payment_mode?: 'free' | 'cash_only' | 'prepaid' | null;
  booking_mode?: 'table' | 'general' | 'mixed' | 'communal' | null;
  // Derived from event_categories.slug — not user-editable. Set by prepareEventDataFromFormData.
  event_type?: string | null;
  category_id?: string | null;
  short_description?: string | null;
  long_description?: string | null;
  brief?: string | null;
  highlights?: string[];
  keywords?: string[];
  primary_keywords?: string[];
  secondary_keywords?: string[];
  local_seo_keywords?: string[];
  image_alt_text?: string | null;
  social_copy_whatsapp?: string | null;
  previous_event_summary?: string | null;
  attendance_note?: string | null;
  cancellation_policy?: string | null;
  accessibility_notes?: string | null;
  slug?: string | null;
  meta_title?: string | null;
  meta_description?: string | null;
  end_time?: string | null;
  duration_minutes?: number | null;
  doors_time?: string | null;
  last_entry_time?: string | null;
  event_status?: string;
  performer_name?: string | null;
  performer_type?: string | null;
  price?: number;
  online_discount_type?: 'fixed' | 'percent' | null;
  online_discount_value?: number | null;
  is_free?: boolean;
  booking_url?: string | null;
  hero_image_url?: string | null;
  thumbnail_image_url?: string | null;
  poster_image_url?: string | null;
  promo_video_url?: string | null;
  highlight_video_urls?: string[];
  gallery_image_urls?: string[];
  faqs?: Array<{ question: string; answer: string; sort_order?: number }>;
  promo_sms_enabled?: boolean;
  marketing_checklist_enabled?: boolean | null;
  bookings_enabled?: boolean;
  booking_cutoff_at?: string | null;
};

type EventBookingMode = NonNullable<CreateEventInput['booking_mode']>;

export function normalizeEventBookingMode(value: unknown): EventBookingMode {
  return value === 'general' || value === 'mixed' || value === 'communal' || value === 'table'
    ? value
    : 'table'
}

export function isCommunalBookingModeTransition(
  currentMode: unknown,
  nextMode: unknown
): boolean {
  const current = normalizeEventBookingMode(currentMode)
  const next = normalizeEventBookingMode(nextMode)
  return current !== next && (current === 'communal' || next === 'communal')
}

export type UpdateEventInput = Partial<CreateEventInput>;

const eventFaqSchema = z.object({
  question: z.string().trim().min(1, 'FAQ question is required'),
  answer: z.string().trim().min(1, 'FAQ answer is required'),
  sort_order: z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return undefined
    const parsed = Number(val)
    return Number.isNaN(parsed) ? undefined : parsed
  }, z.number().int().min(0).optional())
})

const nullableCapacitySchema = z.preprocess(
  (val) => {
    if (val === '' || val === null || val === undefined) return null;
    const num = Number(val);
    return num;
  },
  z.number().int('Capacity must be a whole number').min(0, 'Capacity cannot be negative').max(10000, 'Capacity too large').nullable()
)

const PUBLISHED_EVENT_STATUSES = new Set([
  'scheduled',
  'cancelled',
  'postponed',
  'rescheduled',
  'sold_out'
])

type PublishValidationInput = {
  status?: string | null
  name?: string | null
  date?: string | null
  time?: string | null
  slug?: string | null
  short_description?: string | null
  hero_image_url?: string | null
  thumbnail_image_url?: string | null
  poster_image_url?: string | null
  is_free?: boolean | null
  price?: number | null
  online_discount_type?: string | null
  online_discount_value?: number | null
  payment_mode?: string | null
  booking_mode?: string | null
}

export type PublishValidationResult = {
  errors: string[]
  warnings: string[]
}

function hasValue(value: unknown): boolean {
  return typeof value === 'string' ? value.trim().length > 0 : value !== null && value !== undefined
}

function isPublishedStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return PUBLISHED_EVENT_STATUSES.has(status)
}

function normalizeSlugValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function isWorldCup2026EventName(value: string | null | undefined): boolean {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized.startsWith('world cup 2026:') || normalized.includes('fifa world cup 2026')
}

// The create/update event transaction RPCs whitelist columns and do not
// persist booking_cutoff_at, so it is written via a dedicated admin update,
// mirroring the online-discount helper. Only writes when the
// field was explicitly provided so partial updates never clobber the value.
async function updateEventBookingCutoff(
  eventId: string,
  input: Pick<UpdateEventInput, 'booking_cutoff_at'>
) {
  if (input.booking_cutoff_at === undefined) return null

  const admin = createAdminClient()
  const { data, error } = await admin
    .from('events')
    .update({ booking_cutoff_at: input.booking_cutoff_at })
    .eq('id', eventId)
    .select('*')
    .maybeSingle()

  if (error) {
    logger.error('Failed to update event booking cutoff', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId }
    })
    throw new Error('Failed to update event booking cutoff')
  }

  return data
}

// Written after the event transaction, which only saves the columns it names.
async function updateEventMarketingChecklist(
  eventId: string,
  input: Pick<UpdateEventInput, 'marketing_checklist_enabled'>
) {
  if (input.marketing_checklist_enabled === undefined) return null

  const admin = createAdminClient()
  const { data, error } = await admin
    .from('events')
    .update({ marketing_checklist_enabled: input.marketing_checklist_enabled })
    .eq('id', eventId)
    .select('*')
    .maybeSingle()

  if (error) {
    logger.error('Failed to update the event marketing checklist setting', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId }
    })
    throw new Error('Failed to update the event marketing checklist setting')
  }

  return data
}

async function updateEventOnlineDiscountFields(
  eventId: string,
  input: Pick<UpdateEventInput, 'online_discount_type' | 'online_discount_value'>
) {
  const payload = {
    online_discount_type: input.online_discount_type ?? null,
    online_discount_value: input.online_discount_value ?? null,
  }

  const admin = createAdminClient()
  const { data, error } = await admin
    .from('events')
    .update(payload)
    .eq('id', eventId)
    .select('*')
    .maybeSingle()

  if (error) {
    logger.error('Failed to update event online discount fields', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId }
    })
    throw new Error('Failed to update event online discount')
  }

  return data
}

/**
 * Saves the online discount, the booking cutoff and the marketing checklist setting after the
 * main event write has committed. They are separate writes, so a failure here must not turn a saved event into a reported
 * failure (and skip the audit, reschedule messages and calendar sync that follow): each failure
 * is logged by its writer and comes back as a warning instead.
 */
async function applyPostSaveEventFields(
  eventId: string,
  pricing: Pick<UpdateEventInput, 'online_discount_type' | 'online_discount_value'>,
  input: Pick<UpdateEventInput, 'booking_cutoff_at' | 'marketing_checklist_enabled'>
) {
  const warnings: string[] = []
  let discountEvent: Awaited<ReturnType<typeof updateEventOnlineDiscountFields>> = null
  let cutoffEvent: Awaited<ReturnType<typeof updateEventBookingCutoff>> = null
  try {
    discountEvent = await updateEventOnlineDiscountFields(eventId, pricing)
  } catch {
    warnings.push('Event saved, but the online discount could not be saved. Check it on the event and save again.')
  }
  try {
    cutoffEvent = await updateEventBookingCutoff(eventId, input)
  } catch {
    warnings.push('Event saved, but the booking cutoff could not be saved. Check it on the event and save again.')
  }
  let checklistEvent: Awaited<ReturnType<typeof updateEventMarketingChecklist>> = null
  try {
    checklistEvent = await updateEventMarketingChecklist(eventId, input)
  } catch {
    warnings.push('Event saved, but the marketing checklist setting could not be saved. Check it on the event and save again.')
  }
  return { savedEvent: checklistEvent || cutoffEvent || discountEvent, warnings }
}

/**
 * Generates the event's marketing links after a save. The action answers a failure (including
 * some channels failing) with success false rather than throwing, so the result is what decides
 * the warning; a throw is caught too. Never fails the save.
 */
async function refreshMarketingLinksForSave(eventId: string): Promise<string | null> {
  const warning = 'Event saved but marketing links failed to generate. You can retry from the event detail page.'
  try {
    const result = await generateEventMarketingLinks(eventId)
    if (result && result.success === false) {
      logger.warn('Failed to generate marketing links', {
        metadata: { eventId, error: result.error ?? null }
      })
      return warning
    }
    return null
  } catch (e) {
    logger.warn('Failed to generate marketing links', {
      error: e instanceof Error ? e : new Error(String(e)),
      metadata: { eventId }
    })
    return warning
  }
}

export function isWorldCup2026Event(input: { name?: string | null; slug?: string | null }): boolean {
  const normalizedSlug = typeof input.slug === 'string' ? normalizeSlugValue(input.slug) : ''
  return normalizedSlug.startsWith('world-cup-2026-') || isWorldCup2026EventName(input.name)
}

export function getPublishValidationIssues(input: PublishValidationInput): PublishValidationResult {
  if (!isPublishedStatus(input.status || null)) {
    return { errors: [], warnings: [] }
  }

  const errors: string[] = []
  const warnings: string[] = []

  if (!hasValue(input.name)) errors.push('event name')
  if (!hasValue(input.date)) errors.push('event date')
  if (!hasValue(input.time)) errors.push('event start time')
  if (!hasValue(input.slug)) errors.push('URL slug')
  if (!hasValue(input.short_description)) errors.push('short description')

  // An image is preferred but not required. The website already falls back to its
  // generic what's-on photo (DEFAULT_EVENT_IMAGE), so a missing image is a content
  // gap to chase, not a reason to keep a complete event off sale.
  const hasImage =
    hasValue(input.hero_image_url) ||
    hasValue(input.thumbnail_image_url) ||
    hasValue(input.poster_image_url)

  if (!hasImage) {
    warnings.push('No event image set, so the website will use its generic fallback image')
  }

  const pricing = normalizeEventPricingFields({
    price: input.price,
    online_discount_type: input.online_discount_type,
    online_discount_value: input.online_discount_value,
    is_free: input.is_free,
    payment_mode: input.payment_mode,
  })
  const isFree = input.is_free === true || (input.payment_mode === 'free' && pricing.price === 0)
  const price = pricing.price

  if (!isFree && (price === null || price <= 0)) {
    errors.push('ticket price (or mark event as free)')
  }

  if (pricing.payment_mode === 'prepaid') {
    const onlinePrice = resolveEventPriceAmount(pricing)
    if (onlinePrice <= 0) {
      errors.push('Prepaid events must have a payable online price')
    }
  }

  if (!input.booking_mode) {
    warnings.push('No booking mode set — defaulting to table bookings')
  }

  return { errors, warnings }
}

// Helper function to generate a URL-friendly slug
function generateSlug(name: string, date: string): string {
  const nameSlug = normalizeSlugValue(name).substring(0, 100)

  const dateStr = toLocalIsoDate(new Date(date))

  return normalizeSlugValue(`${nameSlug}-${dateStr}`)
}

// Helper function to format time to HH:MM
function formatTimeToHHMM(time: string | undefined | null): string | undefined | null {
  if (!time) return time

  if (/^([0-1][0-9]|2[0-3]):[0-5][0-9]$/.test(time)) {
    return time
  }

  const [hours, minutes] = time.split(':')
  const formattedHours = hours.padStart(2, '0')
  const formattedMinutes = (minutes || '00').padStart(2, '0')

  return `${formattedHours}:${formattedMinutes}`
}

const keywordArraySchema = z.array(
  z.string()
    .max(100, 'Keyword must be under 100 characters')
    .transform(s => s.trim().replace(/\s+/g, ' '))
    .refine(s => !/<[^>]+>/.test(s), 'Keywords must not contain HTML')
).max(10, 'Maximum 10 keywords per tier').default([])

// Event validation schema
export const eventSchema = z.object({
  name: z.string().min(1, 'Event name is required').max(200, 'Event name too long'),
  date: z.string()
    .min(1, 'Date is required')
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format')
    .refine((val) => {
      return val >= getTodayIsoDate()
    }, { message: 'Event date cannot be in the past' }),
  time: z.string()
    .min(1, 'Time is required')
    .refine((val) => /^([0-1]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$|^24:00(:00)?$/.test(val), 'Invalid time format (HH:MM)')
    .transform(val => {
      if (val.startsWith('24:00')) return '00:00'
      const parts = val.split(':')
      if (parts.length < 2) return val
      return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`
    }),
  capacity: z.preprocess(
    (val) => {
      if (val === '' || val === null || val === undefined) return null;
      const num = Number(val);
      return num;
    },
    z.number().int('Capacity must be a whole number').min(1, 'Capacity must be at least 1').max(10000, 'Capacity too large').nullable()
  ),
  seated_capacity: nullableCapacitySchema.optional(),
  standing_capacity: nullableCapacitySchema.optional(),
  category_id: z.string().uuid().nullable().optional(),
  short_description: z.string().max(500).nullable().optional(),
  long_description: z.string().nullable().optional(),
  brief: z.string().max(50000).nullable().optional(),
  highlights: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  primary_keywords: keywordArraySchema,
  secondary_keywords: keywordArraySchema,
  local_seo_keywords: keywordArraySchema,
  image_alt_text: z.string().max(200).nullable().optional(),
  social_copy_whatsapp: z.string().max(300).nullable().optional(),
  previous_event_summary: z.string().max(300).nullable().optional(),
  attendance_note: z.string().max(200).nullable().optional(),
  cancellation_policy: z.string().max(300).nullable().optional(),
  accessibility_notes: z.string().max(ACCESSIBILITY_NOTES_MAX_LENGTH).nullable().optional(),
  slug: z.string().regex(/^[a-z0-9-]+$/, 'Slug must only contain lowercase letters, numbers, and hyphens').nullable().optional(),
  meta_title: z.string().max(255).nullable().optional(),
  meta_description: z.string().max(500).nullable().optional(),
  end_time: z.string().optional().nullable().transform(val => {
    if (!val || val.trim() === '') return null
    if (val.startsWith('24:00')) return '00:00'
    if (!/^([0-1]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/.test(val)) return null
    const parts = val.split(':')
    return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`
  }),
  duration_minutes: z.number().nullable().optional(),
  doors_time: z.string().optional().nullable().transform(val => {
    if (!val || val.trim() === '') return null
    if (val.startsWith('24:00')) return '00:00'
    if (!/^([0-1]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/.test(val)) return null
    const parts = val.split(':')
    return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`
  }),
  last_entry_time: z.string().optional().nullable().transform(val => {
    if (!val || val.trim() === '') return null
    if (val.startsWith('24:00')) return '00:00'
    if (!/^([0-1]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/.test(val)) return null
    const parts = val.split(':')
    return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`
  }),
  event_status: z.enum(['scheduled', 'cancelled', 'postponed', 'rescheduled', 'sold_out', 'draft']).default('scheduled'),
  booking_mode: z.enum(['table', 'general', 'mixed', 'communal']).default('table'),
  payment_mode: z.enum(['free', 'cash_only', 'prepaid']).nullable().optional(),
  event_type: z.string().trim().max(120).nullable().optional().transform((val) => {
    if (!val) return null
    return val.length > 0 ? val : null
  }),
  performer_name: z.string().max(255).nullable().optional(),
  performer_type: z.string().max(50).nullable().optional(),
  price: z.preprocess(
    (val) => {
      if (val === '' || val === null || val === undefined) return 0;
      const num = Number(val);
      return isNaN(num) ? null : num;
    },
    z.number().min(0).max(99999.99).default(0).nullable()
  ),
  online_discount_type: z.enum(['fixed', 'percent']).nullable().optional(),
  online_discount_value: z.preprocess(
    (val) => {
      if (val === '' || val === null || val === undefined) return null;
      const num = Number(val);
      return isNaN(num) ? null : num;
    },
    z.number().min(0).max(99999.99).nullable().optional()
  ),
  is_free: z.boolean().default(false),
  booking_url: z.string().nullable().optional().transform(val => {
    if (!val || val.trim() === '') return null
    try {
      new URL(val)
      return val
    } catch {
      return null
    }
  }),
  hero_image_url: z.string().nullable().optional().transform(val => {
    if (!val || val.trim() === '') return null
    try {
      new URL(val)
      return val
    } catch {
      return null
    }
  }),
  thumbnail_image_url: z.string().nullable().optional().transform(val => {
    if (!val || val.trim() === '') return null
    try {
      new URL(val)
      return val
    } catch {
      return null
    }
  }),
  poster_image_url: z.string().nullable().optional().transform(val => {
    if (!val || val.trim() === '') return null
    try {
      new URL(val)
      return val
    } catch {
      return null
    }
  }),
  promo_video_url: z.string().nullable().optional().transform(val => {
    if (!val || val.trim() === '') return null
    try {
      new URL(val)
      return val
    } catch {
      return null
    }
  }),
  highlight_video_urls: z.array(z.string()).default([]).transform(urls => {
    return urls.filter(url => {
      if (!url || url.trim() === '') return false
      try {
        new URL(url)
        return true
      } catch {
        return false
      }
    })
  }),
  gallery_image_urls: z.array(z.string()).default([]).transform(urls => {
    return urls.filter(url => {
      if (!url || url.trim() === '') return false
      try {
        new URL(url)
        return true
      } catch {
        return false
      }
    })
  }),
  faqs: z.array(eventFaqSchema).default([]),
  promo_sms_enabled: z.boolean().optional(),
  marketing_checklist_enabled: z.boolean().nullable().optional(),
  bookings_enabled: z.boolean().optional(),
  booking_cutoff_at: z.preprocess(
    (val) => (val === '' || val === undefined ? null : val),
    z.string().datetime({ offset: true }).nullable()
  ).optional()
})

export class EventService {
  static async createEvent(input: CreateEventInput) {
    const supabase = await createClient();

    if (input.booking_mode === 'mixed') {
      throw new Error('Mixed booking mode is only available for existing mixed events.')
    }
    if (normalizeEventBookingMode(input.booking_mode) !== 'general') {
      input = {
        ...input,
        capacity: null,
        seated_capacity: null,
        ...(input.booking_mode === 'communal' ? { standing_capacity: input.standing_capacity ?? 0 } : {}),
      }
    }

    // Determine slug: use provided or generate
    const rawSlug =
      input.slug && input.slug.trim() !== ''
        ? input.slug.trim()
        : generateSlug(input.name, input.date)
    const slug = normalizeSlugValue(rawSlug)

    const publishValidation = getPublishValidationIssues({
      status: input.event_status,
      name: input.name,
      date: input.date,
      time: input.time,
      slug,
      short_description: input.short_description,
      hero_image_url: input.hero_image_url,
      thumbnail_image_url: input.thumbnail_image_url,
      poster_image_url: input.poster_image_url,
      is_free: input.is_free,
      price: input.price,
      online_discount_type: input.online_discount_type,
      online_discount_value: input.online_discount_value,
      payment_mode: input.payment_mode,
      booking_mode: input.booking_mode
    })

    if (publishValidation.errors.length > 0) {
      throw new Error(
        `Published events require: ${publishValidation.errors.join(', ')}. Save as Draft until complete.`
      )
    }

    // Check for duplicate slug
    const { data: existingSlug } = await supabase
      .from('events')
      .select('id')
      .eq('slug', slug)
      .maybeSingle();

    if (existingSlug) {
      throw new Error('An event with this URL slug already exists');
    }

    // Prepare payload
    const forcePromoSmsDisabled = isWorldCup2026Event({ name: input.name, slug })
    const pricing = normalizeEventPricingFields({
      price: input.price,
      online_discount_type: input.online_discount_type,
      online_discount_value: input.online_discount_value,
      is_free: input.is_free,
      payment_mode: input.payment_mode,
    })

    const eventData = {
      ...input,
      slug,
      price: pricing.price,
      online_discount_type: pricing.online_discount_type,
      online_discount_value: pricing.online_discount_value,
      is_free: pricing.is_free,
      payment_mode: pricing.payment_mode,
      ...(forcePromoSmsDisabled ? { promo_sms_enabled: false } : {}),
      // Ensure arrays are not undefined
      highlights: input.highlights || [],
      keywords: input.keywords || [],
      highlight_video_urls: input.highlight_video_urls || [],
      gallery_image_urls: input.gallery_image_urls || []
    };

    // Execute RPC. The function is server-only (BK-105), so it runs through the service-role client; the createEvent
    // action has already checked events manage.
    const { data: event, error } = await createAdminClient().rpc('create_event_transaction', {
      p_event_data: eventData,
      p_faqs: input.faqs || []
    });

    if (error) {
      logger.error('Create event transaction error', { error: error instanceof Error ? error : new Error(String(error)) });
      throw new Error('Failed to create event');
    }

    const postSave = await applyPostSaveEventFields(
      event.id,
      { online_discount_type: pricing.online_discount_type, online_discount_value: pricing.online_discount_value },
      { booking_cutoff_at: input.booking_cutoff_at, marketing_checklist_enabled: input.marketing_checklist_enabled }
    )
    const savedEvent = postSave.savedEvent || event

    // Attempt marketing link generation — non-blocking for save, but capture failures
    const createWarnings = [...postSave.warnings]
    const linksWarning = await refreshMarketingLinksForSave(savedEvent.id)
    if (linksWarning) createWarnings.push(linksWarning)
    const marketingLinksWarning: string | null = createWarnings.length > 0 ? createWarnings.join(' ') : null

    return { ...savedEvent, marketingLinksWarning };
  }

  static async updateEvent(id: string, input: UpdateEventInput, options: UpdateEventOptions = {}) {
    const supabase = await createClient();

    const { data: currentEvent, error: currentEventError } = await supabase
      .from('events')
      .select(`
        id,
        name,
        date,
        time,
        slug,
        event_status,
        short_description,
        hero_image_url,
        thumbnail_image_url,
        poster_image_url,
        is_free,
        price,
        online_discount_type,
        online_discount_value,
        payment_mode,
        booking_mode,
        seated_capacity,
        standing_capacity,
        capacity,
        end_time,
        bookings_enabled,
        booking_cutoff_at,
        online_discount_ends_at
      `)
      .eq('id', id)
      .maybeSingle()

    if (currentEventError || !currentEvent) {
      throw new Error('Event not found')
    }

    const nextStatus = input.event_status ?? currentEvent.event_status
    const nextName = input.name ?? currentEvent.name
    const nextDate = input.date ?? currentEvent.date
    const nextTime = input.time ?? currentEvent.time
    const nextShortDescription = input.short_description ?? currentEvent.short_description
    const nextHeroImage = input.hero_image_url ?? currentEvent.hero_image_url
    const nextThumbnailImage = input.thumbnail_image_url ?? currentEvent.thumbnail_image_url
    const nextPosterImage = input.poster_image_url ?? currentEvent.poster_image_url
    const nextIsFree = input.is_free ?? currentEvent.is_free
    const nextPrice = input.price ?? currentEvent.price
    const nextOnlineDiscountType = input.online_discount_type === undefined ? currentEvent.online_discount_type : input.online_discount_type
    const nextOnlineDiscountValue = input.online_discount_value === undefined ? currentEvent.online_discount_value : input.online_discount_value
    const nextPaymentMode = input.payment_mode ?? currentEvent.payment_mode

    let slug: string | undefined

    const dateChanged = input.date && input.date !== currentEvent.date

    if (typeof input.slug === 'string') {
      const normalizedInputSlug = normalizeSlugValue(input.slug)
      // If the user sent the existing slug unchanged but the date moved,
      // regenerate so the embedded date stays in sync.
      if (dateChanged && normalizedInputSlug === normalizeSlugValue(currentEvent.slug ?? '')) {
        slug = generateSlug(nextName, nextDate)
      } else {
        slug = normalizedInputSlug.length > 0 ? normalizedInputSlug : undefined
      }
    } else {
      const currentSlug = typeof currentEvent.slug === 'string' ? normalizeSlugValue(currentEvent.slug) : ''
      if (dateChanged && currentSlug.length > 0) {
        // Date moved but no explicit slug change — regenerate
        slug = generateSlug(nextName, nextDate)
      } else if (currentSlug.length > 0) {
        slug = currentSlug
      } else if (isPublishedStatus(nextStatus) && nextName && nextDate) {
        slug = generateSlug(nextName, nextDate)
      }
    }

    const currentBookingMode = normalizeEventBookingMode(currentEvent.booking_mode)
    const requestedBookingMode = input.booking_mode === undefined
      ? undefined
      : normalizeEventBookingMode(input.booking_mode)
    const nextBookingMode = requestedBookingMode ?? currentBookingMode

    if (requestedBookingMode === 'mixed' && currentBookingMode !== 'mixed') {
      throw new Error('Mixed booking mode is only available for existing mixed events.')
    }
    if (nextBookingMode === 'communal' && currentBookingMode !== 'communal') {
      input = { ...input, standing_capacity: input.standing_capacity ?? 0 }
    }
    if (nextBookingMode !== 'general') {
      input = { ...input }
      delete input.capacity
      delete input.seated_capacity
    }
    if (requestedBookingMode !== undefined && currentBookingMode !== requestedBookingMode) {
      const { count: activeBookings, error: activeBookingsError } = await supabase
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', id)
        .in('status', ['confirmed', 'pending_payment'])

      if (activeBookingsError) {
        throw new Error('Failed to check active event bookings')
      }

      if ((activeBookings ?? 0) > 0) {
        throw new Error('Cannot change booking mode while this event has active bookings.')
      }
    }

    const publishValidation = getPublishValidationIssues({
      status: nextStatus,
      name: nextName,
      date: nextDate,
      time: nextTime,
      slug: slug || null,
      short_description: nextShortDescription,
      hero_image_url: nextHeroImage,
      thumbnail_image_url: nextThumbnailImage,
      poster_image_url: nextPosterImage,
      is_free: nextIsFree,
      price: typeof nextPrice === 'number' ? nextPrice : Number(nextPrice || 0),
      online_discount_type: nextOnlineDiscountType,
      online_discount_value: typeof nextOnlineDiscountValue === 'number' ? nextOnlineDiscountValue : Number(nextOnlineDiscountValue || 0),
      payment_mode: nextPaymentMode,
      booking_mode: nextBookingMode
    })

    if (publishValidation.errors.length > 0) {
      throw new Error(
        `Published events require: ${publishValidation.errors.join(', ')}. Save as Draft until complete.`
      )
    }

    if (slug) {
      // Check for duplicate slug (excluding current event)
      const { data: existing } = await supabase
        .from('events')
        .select('id')
        .eq('slug', slug)
        .neq('id', id)
        .maybeSingle();

      if (existing) {
        throw new Error('An event with this URL slug already exists');
      }
    }

    // Prepare payload
    const forcePromoSmsDisabled = isWorldCup2026Event({
      name: nextName,
      slug: slug ?? currentEvent.slug,
    })
    const pricing = normalizeEventPricingFields({
      price: nextPrice,
      online_discount_type: nextOnlineDiscountType,
      online_discount_value: nextOnlineDiscountValue,
      is_free: nextIsFree,
      payment_mode: nextPaymentMode,
    })

    // Who this change affects, and whether it may go ahead, needs a manager to confirm, or is
    // refused (BK-026, BK-027, BK-036, BK-073; owner decisions D8 and D9). The counts are read
    // only when a field that matters to booked guests changes.
    const currentPaymentMode = resolveEventPaymentMode(currentEvent) as EventPaymentModeValue
    const currentPrice = Number(currentEvent.price ?? 0)
    const nextCapacity = nextBookingMode === 'general' && input.capacity !== undefined ? (input.capacity ?? null) : null
    const nextEndTime = input.end_time === undefined ? undefined : input.end_time
    const touchesGuests =
      nextDate !== currentEvent.date ||
      String(nextTime ?? '').slice(0, 5) !== String(currentEvent.time ?? '').slice(0, 5) ||
      (nextEndTime !== undefined && String(nextEndTime ?? '').slice(0, 5) !== String(currentEvent.end_time ?? '').slice(0, 5)) ||
      nextStatus !== currentEvent.event_status ||
      pricing.payment_mode !== currentPaymentMode ||
      Number(pricing.price ?? 0) !== currentPrice ||
      (nextCapacity !== null && nextCapacity !== currentEvent.capacity)
    const impact = touchesGuests ? await loadEventBookingImpact(createAdminClient(), id) : EMPTY_EVENT_BOOKING_IMPACT
    const assessment = assessEventChange({
      current: {
        date: currentEvent.date,
        time: currentEvent.time,
        end_time: currentEvent.end_time,
        event_status: currentEvent.event_status,
        payment_mode: currentPaymentMode,
        price: currentPrice,
        capacity: currentEvent.capacity,
        booking_mode: currentBookingMode,
        booking_cutoff_at: currentEvent.booking_cutoff_at,
        online_discount_ends_at: currentEvent.online_discount_ends_at,
      },
      next: {
        date: nextDate,
        time: nextTime,
        end_time: nextEndTime,
        event_status: nextStatus,
        payment_mode: pricing.payment_mode as EventPaymentModeValue,
        price: Number(pricing.price ?? 0),
        capacity: nextCapacity,
      },
      impact,
      // BK-073: move_event_seated_bookings_v01 takes the tables and seats to the new time.
      seatedBookingsMoveWithEvent: true,
      lifecycleAction: options.lifecycleAction === true,
    })
    if (assessment.blockers.length > 0) {
      throw new EventChangeBlockedError(assessment.blockers.join(' '))
    }
    if (assessment.confirmations.length > 0 && options.confirmedChanges !== true) {
      throw new EventChangeNeedsConfirmationError(assessment.confirmations, impact)
    }

    // A night moved back from cancelled reopens for bookings. The cancellation closed booking_open
    // and nothing opened it again, so every channel kept refusing (BK-035).
    const reopensBookings = currentEvent.event_status === 'cancelled' && nextStatus !== 'cancelled'

    const eventData = {
      ...input,
      ...(reopensBookings ? { booking_open: true } : {}),
      ...(requestedBookingMode !== undefined ? { booking_mode: requestedBookingMode } : {}),
      price: pricing.price,
      online_discount_type: pricing.online_discount_type,
      online_discount_value: pricing.online_discount_value,
      is_free: pricing.is_free,
      payment_mode: pricing.payment_mode,
      slug, // might be undefined, handled by COALESCE in SQL
      ...(forcePromoSmsDisabled ? { promo_sms_enabled: false } : {})
    };
    const faqs = input.faqs !== undefined ? input.faqs : null // null = preserve existing; array = replace

    const describeUpdateError = (error: unknown): Error => {
      const message = getSupabaseErrorMessage(error)
      if (message.includes('standing_capacity_below_bookings')) {
        return new Error('The standing ticket limit cannot be lower than the standing tickets already reserved.')
      }
      if (message.includes('event_mode_has_active_bookings')) {
        return new Error('Cannot change booking mode while this event has active bookings.')
      }
      if (message.includes('event_payment_mode_locked')) {
        return new EventChangeBlockedError(EVENT_PAYMENT_MODE_LOCKED_MESSAGE)
      }
      return new Error('Failed to update event')
    }

    // BK-073: a seated night's tables and communal seats move with it. One database call moves
    // the event's date and time and every linked seat, then saves the rest of this edit through
    // update_event_transaction, in one transaction: if any booking does not fit, or the rest of
    // the edit is refused, nothing changes at all (review on PR 280).
    const startMoves =
      nextDate !== currentEvent.date ||
      String(nextTime ?? '').slice(0, 5) !== String(currentEvent.time ?? '').slice(0, 5) ||
      (nextEndTime !== undefined && String(nextEndTime ?? '').slice(0, 5) !== String(currentEvent.end_time ?? '').slice(0, 5))
    const seatedMove = startMoves && impact.seatedBookings > 0 && isSeatedBookingMode(currentBookingMode)

    let event: Record<string, any>
    if (seatedMove) {
      const { data: moveResult, error: moveError } = await createAdminClient().rpc('move_event_seated_bookings_v01', {
        p_event_id: id,
        p_new_date: nextDate,
        p_new_time: String(nextTime ?? '').slice(0, 5),
        ...(nextEndTime ? { p_new_end_time: String(nextEndTime).slice(0, 5) } : {}),
        ...(typeof input.duration_minutes === 'number' ? { p_new_duration_minutes: input.duration_minutes } : {}),
        p_event_data: eventData,
        p_faqs: faqs,
      })
      if (moveError) {
        logger.error('Moving an event with its seated bookings failed', {
          error: new Error(getSupabaseErrorMessage(moveError)),
          metadata: { eventId: id },
        })
        const described = describeUpdateError(moveError)
        if (described.message !== 'Failed to update event') throw described
        throw new EventChangeBlockedError('The seated bookings could not be moved to the new time, so nothing has changed. Try again, or ask for help moving them.')
      }
      const moved = (moveResult ?? {}) as { state?: string; reason?: unknown; bookings?: unknown; event?: Record<string, any> | null }
      if (moved.state !== 'moved' || !moved.event) {
        throw new EventChangeBlockedError(describeSeatedMoveRefusal(moved))
      }
      event = moved.event
    } else {
      // Execute RPC. The function is server-only (BK-105), so it runs through the service-role
      // client; the updateEvent action has already checked events manage.
      const { data: updated, error } = await createAdminClient().rpc('update_event_transaction', {
        p_event_id: id,
        p_event_data: eventData,
        p_faqs: faqs,
      });

      if (error) {
        logger.error('Update event transaction error', { error: error instanceof Error ? error : new Error(String(error)) });
        throw describeUpdateError(error)
      }
      event = updated as Record<string, any>
    }

    const postSave = await applyPostSaveEventFields(
      id,
      { online_discount_type: pricing.online_discount_type, online_discount_value: pricing.online_discount_value },
      { booking_cutoff_at: input.booking_cutoff_at, marketing_checklist_enabled: input.marketing_checklist_enabled }
    )
    const savedEvent = postSave.savedEvent || event

    // Attempt marketing link refresh — non-blocking for save, but capture failures
    const marketingLinksWarning: string | null = await refreshMarketingLinksForSave(savedEvent.id)

    const before: EventChangeSnapshot = {}
    for (const field of AUDITED_EVENT_FIELDS) {
      before[field] = (currentEvent as Record<string, unknown>)[field] ?? null
    }

    return {
      ...savedEvent,
      _before: before,
      _impact: impact,
      _warnings: [...assessment.warnings, ...postSave.warnings],
      _oldDate: currentEvent.date as string | null,
      _oldTime: currentEvent.time as string | null,
      _oldName: currentEvent.name as string | null,
      _oldStatus: currentEvent.event_status as string | null,
      marketingLinksWarning,
    };
  }

  static async deleteEvent(id: string): Promise<{ name: string; date: string } | { error: string }> {
    const supabase = createAdminClient();

    // Get event details for return/audit
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('name, date')
      .eq('id', id)
      .maybeSingle();

    if (eventError) {
      logger.error('Event deletion prefetch error', {
        error: new Error(getSupabaseErrorMessage(eventError)),
        metadata: { eventId: id },
      });
      throw new Error('Failed to load event');
    }

    if (!event) {
      throw new Error('Event not found');
    }

    // Check for active bookings before deletion
    const { count: activeBookings, error: activeBookingsError } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', id)
      .in('status', ['confirmed', 'pending_payment'])

    if (activeBookingsError) {
      logger.error('Event active-booking deletion check error', {
        error: new Error(getSupabaseErrorMessage(activeBookingsError)),
        metadata: { eventId: id },
      });
      throw new Error('Failed to check event bookings');
    }

    if (activeBookings && activeBookings > 0) {
      return {
        error: `Cannot delete this event — it has ${activeBookings} active booking${activeBookings !== 1 ? 's' : ''}. Cancel the event first to notify customers and process refunds, then delete.`
      }
    }

    const { count: checkIns, error: checkInsError } = await supabase
      .from('event_check_ins')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', id)

    if (checkInsError) {
      logger.error('Event check-in deletion check error', {
        error: new Error(getSupabaseErrorMessage(checkInsError)),
        metadata: { eventId: id },
      });
      throw new Error('Failed to check event history');
    }

    if (checkIns && checkIns > 0) {
      return {
        error: `Cannot delete this event — it has ${checkIns} check-in record${checkIns !== 1 ? 's' : ''}.`
      }
    }

    // The promo rows below reference the event with no cascade, so they must go before the event
    // does, and that cleanup cannot be undone. Check first what the database would refuse: the
    // paid-booking delete guard (migration 20260927155048) stops the cascade onto a booking that
    // still holds a payment, which would otherwise leave the event with its promo history wiped.
    const { data: eventBookings, error: eventBookingsError } = await supabase
      .from('bookings')
      .select('id')
      .eq('event_id', id);

    if (eventBookingsError) {
      logger.error('Event deletion booking lookup error', {
        error: new Error(getSupabaseErrorMessage(eventBookingsError)),
        metadata: { eventId: id },
      });
      throw new Error('Failed to check event bookings');
    }

    const eventBookingIds = (eventBookings ?? []).map((row: { id: string }) => row.id);
    if (eventBookingIds.length > 0) {
      const { count: paidBookings, error: paidBookingsError } = await supabase
        .from('payments')
        .select('id', { count: 'exact', head: true })
        .in('event_booking_id', eventBookingIds)
        .or('charge_type.is.null,charge_type.neq.refund')
        .in('status', ['succeeded', 'partially_refunded']);

      if (paidBookingsError) {
        logger.error('Event deletion payment check error', {
          error: new Error(getSupabaseErrorMessage(paidBookingsError)),
          metadata: { eventId: id },
        });
        throw new Error('Failed to check event payments');
      }

      if (paidBookings && paidBookings > 0) {
        return { error: 'Cannot delete this event: some of its bookings still hold a payment. Refund them first, or keep the event.' };
      }
    }

    const cleanupTables = ['sms_promo_context', 'promo_sequence'] as const;
    for (const table of cleanupTables) {
      const { error: cleanupError } = await supabase
        .from(table)
        .delete()
        .eq('event_id', id);

      if (cleanupError) {
        logger.error('Event deletion cleanup error', {
          error: new Error(getSupabaseErrorMessage(cleanupError)),
          metadata: { eventId: id, table },
        });
        throw new Error('Failed to clean up event references');
      }
    }

    const { data: deletedEvent, error } = await supabase
      .from('events')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();

    if (error) {
      const message = getSupabaseErrorMessage(error);
      logger.error('Event deletion error', {
        error: new Error(message),
        metadata: { eventId: id },
      });

      if (message.toLowerCase().includes('active booking')) {
        return { error: 'Cannot delete this event — it has active bookings. Cancel the event first, then delete.' };
      }

      // The paid-booking delete guard (migration 20260927155048) refuses a booking that still holds money.
      if (message.toLowerCase().includes('holds a payment')) {
        return { error: 'Cannot delete this event: some of its bookings still hold a payment. Refund them first, or keep the event.' };
      }

      throw new Error(message || 'Failed to delete event');
    }

    if (!deletedEvent) {
      throw new Error('Event not found');
    }

    return event;
  }

  static async getEventFAQs(eventId: string) {
    const supabase = await createClient();

    const { data, error } = await supabase
      .from('event_faqs')
      .select('id, event_id, question, answer, sort_order, created_at, updated_at')
      .eq('event_id', eventId)
      .order('sort_order', { ascending: true });

    if (error) {
      logger.error('Error fetching event FAQs', { error: error instanceof Error ? error : new Error(String(error)) });
      throw new Error('Failed to fetch FAQs');
    }
    return data;
  }

  static async getEventById(eventId: string) {
    const supabase = await createClient();
    const { data: event, error } = await supabase
      .from('events')
      .select('*, faqs:event_faqs(*), category:event_categories(*)')
      .eq('id', eventId)
      .maybeSingle();

    if (error) {
      logger.error('Error fetching event by ID', { error: error instanceof Error ? error : new Error(String(error)) });
      throw new Error('Failed to fetch event');
    }
    return event ? (await attachEventCapacity(createAdminClient(), [event]))[0] : null;
  }

  static async getEventsByDate(date: string) {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('events')
      .select('*, category:event_categories(*)')
      .eq('date', date)
      .neq('event_status', 'cancelled')
      .order('time', { ascending: true });

    if (error) {
      logger.error('Error fetching events by date', { error: error instanceof Error ? error : new Error(String(error)) });
      throw new Error('Failed to fetch events');
    }

    return attachEventCapacity(createAdminClient(), data || []);
  }

  static async getEvents(options?: {
    status?: 'all' | 'scheduled' | 'cancelled' | 'postponed' | 'rescheduled' | 'sold_out';
    searchTerm?: string;
    page?: number;
    pageSize?: number;
    orderBy?: string;
    orderAsc?: boolean;
    dateFrom?: string;
    dateTo?: string;
    categoryId?: string;
  }) {
    const supabase = await createClient();
    const { status = 'scheduled', searchTerm, page = 1, pageSize = 10, orderBy = 'date', orderAsc = true, dateFrom, dateTo, categoryId } = options || {};

    let query = supabase
      .from('events')
      .select('*, category:event_categories(*), bookings:bookings(seats, status, is_reminder_only, hold_expires_at)', { count: 'exact' });

    if (status !== 'all') {
      query = query.eq('event_status', status);
    }
    if (dateFrom) {
      query = query.gte('date', dateFrom);
    }
    if (dateTo) {
      query = query.lte('date', dateTo);
    }
    if (categoryId) {
      query = query.eq('category_id', categoryId);
    }
    if (searchTerm) {
      const sanitizedSearch = sanitizeEventSearchTerm(searchTerm);
      if (sanitizedSearch.length > 0) {
        const searchPattern = `%${sanitizedSearch}%`;
        query = query.or(
          `name.ilike.${searchPattern},slug.ilike.${searchPattern},short_description.ilike.${searchPattern}`
        );
      }
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    const { data, count, error } = await query
      .order(orderBy, { ascending: orderAsc })
      .range(from, to);

    if (error) {
      logger.error('Error fetching events', { error: error instanceof Error ? error : new Error(String(error)) });
      throw new Error('Failed to fetch events');
    }

    const eventIds = (data || []).map((row: Record<string, unknown>) => row.id as string)

    const clickCountMap: Record<string, number> = {}
    if (eventIds.length > 0) {
      const adminDb = createAdminClient()

      // One event owns many ad variants, so this read passes the 1,000 rows Supabase
      // returns per request well before the events list itself does: the calendar and
      // the transfer list ask for 500 events at a time and already match 1,303 links.
      // A cut result understates the click counts with no error, so page the read and
      // order it so the pages cannot overlap or skip a row.
      try {
        const linkRows = await fetchAllRows<{ metadata: unknown; click_count: number | null }>(
          (from, to) =>
            adminDb
              .from('short_links')
              .select('metadata, click_count')
              // One indexable condition (idx_short_links_event_id) rather than one
              // metadata @> condition per event, which forced a full table scan.
              .in('metadata->>event_id', eventIds)
              .order('id')
              .range(from, to),
          { label: 'event link clicks' }
        )

        for (const row of linkRows) {
          const eid = (row.metadata as Record<string, unknown>)?.event_id as string
          if (eid) {
            clickCountMap[eid] = (clickCountMap[eid] || 0) + ((row.click_count as number) || 0)
          }
        }
      } catch (error) {
        // Link clicks are a nice-to-have column on the list. As before, a failed read
        // leaves every count at zero rather than taking the whole events page down.
        logger.error('Error fetching event link clicks', {
          error: error instanceof Error ? error : new Error(String(error)),
        })
      }
    }

    const resolvedEvents = await attachEventCapacity(createAdminClient(), data || [])
    const events = resolvedEvents.map((row: Record<string, unknown>) => {
      const bookings = Array.isArray(row.bookings)
        ? row.bookings as { seats: number | null; status: string | null; is_reminder_only?: boolean | null; hold_expires_at?: string | null }[]
        : []
      const stats = buildEventBookingStats(
        row as Record<string, unknown>,
        bookings,
        [{ clickCount: clickCountMap[row.id as string] || 0 }],
      )
      const booked_count = stats.totalSeats
      const link_clicks = stats.totalLinkClicks
      const { bookings: _bookings, ...event } = row
      return { ...event, booked_count, link_clicks }
    })

    return {
      events,
      pagination: {
        totalCount: count || 0,
        currentPage: page,
        pageSize,
        totalPages: count ? Math.ceil(count / pageSize) : 0,
      }
    };
  }

  /**
   * The events calendar's rows: only the columns it renders, for one window of
   * dates. Unlike getEvents it reads no short links and no capacity snapshot,
   * neither of which the calendar shows; together they cost about two seconds
   * when run for every event ever held. The seat count is the same totalSeats
   * figure getEvents reports, built from the embedded bookings.
   */
  static async getCalendarEvents(options: { dateFrom: string; dateTo: string }): Promise<CalendarEventRow[]> {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('events')
      .select(
        'id, name, date, time, event_status, hero_image_url, poster_image_url, thumbnail_image_url, brief, short_description, long_description, bookings:bookings(seats, status, is_reminder_only, hold_expires_at)'
      )
      .gte('date', options.dateFrom)
      .lte('date', options.dateTo)
      .order('date', { ascending: true })
      .order('time', { ascending: true });

    if (error) {
      logger.error('Error fetching calendar events', { error: error instanceof Error ? error : new Error(String(error)) });
      throw new Error('Failed to fetch events');
    }

    return (data || []).map((row) => {
      const { bookings, ...event } = row as typeof row & {
        bookings: { seats: number | null; status: string | null; is_reminder_only?: boolean | null; hold_expires_at?: string | null }[] | null
      }
      const stats = buildEventBookingStats({}, Array.isArray(bookings) ? bookings : [], []);
      return { ...event, booked_count: stats.totalSeats } as CalendarEventRow;
    });
  }

  /**
   * Cancellation cascade: cancel all active bookings for an event,
   * process refunds, send SMS notifications, and clean up waitlist.
   * Runs synchronously so the admin sees the result.
   */
  static async cancelEventBookings(params: {
    eventId: string
    eventName: string
    eventDate: string
    eventTime: string
    cancelledBy: string
    supabase: ReturnType<typeof createAdminClient>
  }): Promise<EventCancellationResult> {
    const { eventId, eventName, eventDate, eventTime, cancelledBy, supabase: db } = params
    let bookingsCancelled = 0
    let bookingsFailed = 0
    const failedBookingIds: string[] = []
    let refundsProcessed = 0
    let refundsFailed = 0
    let customersNotified = 0
    // Tickets paid at the bar, in cash or on the card terminal, cannot go back through PayPal; a
    // person hands the money back and records it (BK-135). Listed in the job result and the alert.
    const barRefundsOwed: EventCancellationResult['barRefundsOwed'] = []

    // 1. Fetch the bookings to cancel, and the payments to refund, before anything changes.
    // Both reads used to ignore their errors: a failed bookings read looked like "no bookings",
    // and a failed payments read cancelled everyone, refunded nobody, told guests nothing about
    // their money and still reported success. A re-run could not find them, because their
    // bookings were already cancelled (BK-025). Now either failure throws before any booking is
    // cancelled, so the job fails and its retry starts from the same place.
    // Expired bookings are read too: one PayPal paid for after its hold lapsed is owed a refund
    // when the night is cancelled (BK-018).
    const { data: bookingRows, error: bookingsError } = await db
      .from('bookings')
      .select('id, customer_id, seats, status, customers!inner(id, first_name, mobile_number, sms_status)')
      .eq('event_id', eventId)
      .in('status', ['confirmed', 'pending_payment', 'expired'])

    if (bookingsError) {
      throw new Error(`Could not read the bookings for the cancelled event, so none were cancelled: ${bookingsError.message}`)
    }

    const candidateIds = (bookingRows ?? []).map((b) => b.id)
    let payments: Array<{
      id: string
      event_booking_id: string | null
      amount: number | null
      status: string | null
      payment_provider: string | null
      payment_method: string | null
    }> = []
    // What has already gone back, by the payment it came from, so each payment is asked only for
    // what it still holds (BK-136). Asking for the original amount after a partial refund made
    // PayPal return the remainder, and the result read as a failed refund.
    const refundedByPayment = new Map<string, number>()
    const unattributedRefundsByBooking = new Map<string, number>()
    if (candidateIds.length > 0) {
      const [{ data: paymentRows, error: paymentsError }, { data: refundRows, error: refundsError }] = await Promise.all([
        db
          .from('payments')
          .select('id, event_booking_id, amount, status, payment_provider, payment_method')
          .in('event_booking_id', candidateIds)
          .in('charge_type', ['prepaid_event', 'seat_increase'])
          .in('status', ['succeeded', 'partially_refunded']),
        db
          .from('payments')
          .select('event_booking_id, amount, metadata')
          .in('event_booking_id', candidateIds)
          .eq('charge_type', 'refund')
          .in('status', ['refunded', 'pending', 'succeeded']),
      ])

      if (paymentsError) {
        throw new Error(`Could not read the payments for the cancelled event, so no booking was cancelled: ${paymentsError.message}`)
      }
      if (refundsError) {
        throw new Error(`Could not read the refunds for the cancelled event, so no booking was cancelled: ${refundsError.message}`)
      }
      payments = paymentRows ?? []
      for (const refund of refundRows ?? []) {
        const amount = Math.max(0, Number(refund.amount ?? 0))
        const source = (refund.metadata as Record<string, unknown> | null)?.['source_payment_id']
        if (typeof source === 'string' && source) {
          refundedByPayment.set(source, (refundedByPayment.get(source) ?? 0) + amount)
        } else if (refund.event_booking_id) {
          unattributedRefundsByBooking.set(refund.event_booking_id, (unattributedRefundsByBooking.get(refund.event_booking_id) ?? 0) + amount)
        }
      }
    }

    const paidBookingIds = new Set(payments.map((payment) => payment.event_booking_id).filter(Boolean))
    // An expired booking matters only when money was taken for it.
    const bookings = (bookingRows ?? []).filter((b) => b.status !== 'expired' || paidBookingIds.has(b.id))

    if (bookings.length === 0) {
      // Still close booking_open and clean waitlist even if no active bookings
      await settleWrite(
        db.from('events').update({ booking_open: false }).eq('id', eventId),
        { table: 'events', what: 'Closing bookings on the cancelled event', ids: { eventId } }
      )
      await settleWrite(
        db.from('waitlist_entries')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
          .eq('event_id', eventId)
          .in('status', [...OPEN_WAITLIST_ENTRY_STATUSES]),
        { table: 'waitlist_entries', what: 'Cancelling waitlist entries for the cancelled event', ids: { eventId } }
      )
      await settleWrite(
        db.from('waitlist_offers')
          .update({ status: 'cancelled', expired_at: new Date().toISOString() })
          .eq('event_id', eventId)
          .in('status', [...OPEN_WAITLIST_OFFER_STATUSES]),
        { table: 'waitlist_offers', what: 'Cancelling waitlist offers for the cancelled event', ids: { eventId } }
      )
      return { bookingsCancelled, bookingsFailed, failedBookingIds, refundsProcessed, refundsFailed, customersNotified, barRefundsOwed }
    }

    // Track refund results per booking for SMS/email. amount and status are what PayPal returned;
    // barAmount is money taken at the bar that a person hands back, kept apart so a guest who paid
    // £80 online and £45 at the bar is not told to collect £125 at the bar (review finding on PR
    // 277). partOfPayment is set when only the rest of a partly refunded payment went back.
    const refundResults = new Map<string, { status: EventRefundResult['status']; amount: number; barAmount: number; partOfPayment: boolean }>()

    // 2. Cancel each booking, release its holds and tables, then refund it straight away, so a
    // failure part way through never leaves a cancelled booking that nobody will refund.
    for (const booking of bookings) {
      const customer = booking.customers as unknown as { id: string } | undefined
      try {
        const cancelled = await settleWrite(
          db
            .from('bookings')
            .update({
              status: 'cancelled',
              cancelled_at: new Date().toISOString(),
              cancelled_by: cancelledBy
            })
            .eq('id', booking.id),
          { table: 'bookings', what: 'Cancelling the booking for the cancelled event', ids: { eventId, bookingId: booking.id } }
        )

        // The booking is still live, so the guest must not be refunded or told it is cancelled,
        // and its holds and table bookings stay as they are. It is counted, the other bookings
        // carry on, and the job result and audit row tell staff to cancel it individually.
        if (!cancelled) {
          bookingsFailed++
          failedBookingIds.push(booking.id)
          continue
        }

        // Release active holds
        await settleWrite(
          db
            .from('booking_holds')
            .update({ status: 'released', released_at: new Date().toISOString() })
            .eq('event_booking_id', booking.id)
            .eq('status', 'active'),
          { table: 'booking_holds', what: 'Releasing holds for the cancelled booking', ids: { eventId, bookingId: booking.id } }
        )

        // Cancel associated table bookings
        await settleWrite(
          db
            .from('table_bookings')
            .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
            .eq('event_booking_id', booking.id)
            .in('status', ['confirmed', 'pending_payment']),
          { table: 'table_bookings', what: 'Cancelling table bookings linked to the cancelled booking', ids: { eventId, bookingId: booking.id } }
        )

        bookingsCancelled++
      } catch (err) {
        // Not known to be cancelled, so it is neither refunded nor told it is cancelled.
        bookingsFailed++
        failedBookingIds.push(booking.id)
        logger.error('Failed to cancel booking during event cancellation', {
          error: err instanceof Error ? err : new Error(String(err)),
          metadata: { bookingId: booking.id, eventId }
        })
        continue
      }

      // 3. Refund this booking's payments: what each still holds, never its original amount.
      // Refunds recorded without a source payment come off the booking's payments in order.
      let unattributed = unattributedRefundsByBooking.get(booking.id) ?? 0
      for (const payment of payments.filter((row) => row.event_booking_id === booking.id)) {
        const paymentAmount = Math.max(0, Number(payment.amount ?? 0))
        let stillHeld = Math.max(0, paymentAmount - (refundedByPayment.get(payment.id) ?? 0))
        const fromUnattributed = Math.min(stillHeld, unattributed)
        stillHeld = Math.round((stillHeld - fromUnattributed) * 100) / 100
        unattributed -= fromUnattributed
        const partOfPayment = stillHeld + 0.004 < paymentAmount
        const existing = refundResults.get(booking.id) ?? { status: 'succeeded' as EventRefundResult['status'], amount: 0, barAmount: 0, partOfPayment: false }
        existing.partOfPayment = existing.partOfPayment || partOfPayment
        refundResults.set(booking.id, existing)
        if (stillHeld <= 0) continue

        if (payment.payment_provider === 'manual') {
          barRefundsOwed.push({ bookingId: booking.id, paymentId: payment.id, amount: stillHeld, method: payment.payment_method ?? null })
          existing.barAmount = Math.round((existing.barAmount + stillHeld) * 100) / 100
          continue
        }

        try {
          const refundResult = await processEventRefund(db, {
            bookingId: booking.id,
            customerId: customer?.id || '',
            eventId,
            amount: stillHeld,
            reason: 'event_cancelled',
            sourcePaymentId: payment.id,
            // One refund per payment: a retried job replays it rather than refunding twice.
            metadata: { cancelled_by: cancelledBy, idempotency_key: `event-cancelled-refund:${payment.id}` }
          })
          if (refundResult.status === 'succeeded' || refundResult.status === 'pending') {
            refundsProcessed++
          } else if (refundResult.status === 'manual_required' || refundResult.status === 'failed') {
            refundsFailed++
            await alertEventPaymentNeedsAPerson(db, {
              bookingId: booking.id,
              kind: 'refund_failed',
              reason: refundResult.reason ?? refundResult.status,
              amount: stillHeld,
              source: 'whole event cancellation',
            })
          }
          existing.amount = Math.round((existing.amount + refundResult.amount) * 100) / 100
          if (refundResult.status !== 'succeeded') {
            existing.status = refundResult.status
          }
        } catch (err) {
          refundsFailed++
          existing.status = 'failed'
          existing.amount = Math.round((existing.amount + stillHeld) * 100) / 100
          logger.error('Failed to process refund during event cancellation', {
            error: err instanceof Error ? err : new Error(String(err)),
            metadata: { paymentId: payment.id, bookingId: booking.id, eventId }
          })
          await alertEventPaymentNeedsAPerson(db, {
            bookingId: booking.id,
            kind: 'refund_failed',
            reason: err instanceof Error ? err.message.slice(0, 200) : 'the refund threw',
            amount: stillHeld,
            source: 'whole event cancellation',
          })
        }
      }
    }

    const uncancelledBookingIds = new Set(failedBookingIds)

    if (barRefundsOwed.length > 0) {
      await alertBarRefundsOwed(db, { eventId, eventName, owed: barRefundsOwed })
    }

    // 4. Tell each guest, by email and text
    const formattedDate = formatEventDateForSms(eventDate, eventTime)
    const reachedBookingIds = new Set<string>()

    for (const booking of bookings) {
      if (uncancelledBookingIds.has(booking.id)) continue
      const customer = booking.customers as unknown as {
        id: string
        first_name: string | null
        mobile_number: string | null
        sms_status: string | null
      }
      const refundResult = refundResults.get(booking.id)
      const barAmount = refundResult?.barAmount ?? 0
      // Paid only at the bar: the refund sentence is the bar one. Paid both ways: the PayPal
      // sentence, then what is handed back at the bar.
      const barOnly = barAmount > 0 && (refundResult?.amount ?? 0) <= 0
      // A booking with no payment row took no money, so it gets no refund sentence at all.
      // Passing 0 here is what told guests who had never paid "Refund amount: £0.00".
      // Only a send that went through counts as telling the guest (BK-089): emails were never
      // counted and failed texts were.
      const emailResult = await sendEventBookingCancelledEmail(db, {
        bookingId: booking.id,
        refundStatus: barOnly ? 'bar_refund_due' : (refundResult?.status ?? null),
        refundAmount: barOnly ? barAmount : (refundResult?.amount ?? null),
        currency: 'GBP',
        reason: 'event_cancelled',
        paymentTaken: Boolean(refundResult),
        refundIsRestOfPayment: refundResult?.partOfPayment === true,
        ...(barAmount > 0 && !barOnly ? { barRefundAmount: barAmount } : {})
      })
      if (emailResult?.success === true) reachedBookingIds.add(booking.id)
      // An email held back because its send log could not be read may already have gone, so no
      // text follows it either (the email sender fails closed with deferred: true).
      if ((emailResult as { deferred?: boolean } | null | undefined)?.deferred === true) continue

      if (!customer?.sms_status || customer.sms_status !== 'active' || !customer.mobile_number) continue

      try {
        const isPrepaid = !!refundResult
        const refundNote = buildRefundNote({
          isPrepaid,
          refundSucceeded: refundResult?.status === 'succeeded' || refundResult?.status === 'pending',
          refundAmount: barOnly ? barAmount : (refundResult?.amount ?? null),
          restOfPayment: refundResult?.partOfPayment === true,
          returnedAtBar: barOnly,
          ...(barAmount > 0 && !barOnly ? { barRefundAmount: barAmount } : {})
        })

        const smsBody = buildEventCancelledSms({
          firstName: customer.first_name,
          eventName,
          eventDate: formattedDate,
          refundNote
        })

        const smsResult = await sendSMS(customer.mobile_number, smsBody, {
          customerId: customer.id,
          metadata: {
            template_key: 'event_cancelled',
            event_id: eventId,
            event_booking_id: booking.id
          }
        })
        if (smsResult?.success === true) reachedBookingIds.add(booking.id)
      } catch (err) {
        logger.error('Failed to send cancellation SMS', {
          error: err instanceof Error ? err : new Error(String(err)),
          metadata: { bookingId: booking.id, eventId }
        })
      }
    }

    // 5. Release waitlist entries and offers
    await settleWrite(
      db
        .from('waitlist_entries')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
        .eq('event_id', eventId)
        .in('status', [...OPEN_WAITLIST_ENTRY_STATUSES]),
      { table: 'waitlist_entries', what: 'Cancelling waitlist entries for the cancelled event', ids: { eventId } }
    )

    await settleWrite(
      db
        .from('waitlist_offers')
        .update({ status: 'cancelled', expired_at: new Date().toISOString() })
        .eq('event_id', eventId)
        .in('status', [...OPEN_WAITLIST_OFFER_STATUSES]),
      { table: 'waitlist_offers', what: 'Cancelling waitlist offers for the cancelled event', ids: { eventId } }
    )

    // 6. Set booking_open = false
    await settleWrite(
      db
        .from('events')
        .update({ booking_open: false })
        .eq('id', eventId),
      { table: 'events', what: 'Closing bookings on the cancelled event', ids: { eventId } }
    )

    if (bookingsFailed > 0) {
      logger.error('Event cancellation left bookings uncancelled; their guests were not told or refunded', {
        metadata: { eventId, bookingsFailed, failedBookingIds }
      })
    }

    customersNotified = reachedBookingIds.size
    const notReachedBookingIds = bookings
      .map((booking) => booking.id)
      .filter((id) => !uncancelledBookingIds.has(id) && !reachedBookingIds.has(id))

    return { bookingsCancelled, bookingsFailed, failedBookingIds, refundsProcessed, refundsFailed, customersNotified, notReachedBookingIds, barRefundsOwed }
  }
}

export interface EventCancellationResult {
  bookingsCancelled: number
  /** Bookings whose cancel write failed: still live, guest not refunded or told. */
  bookingsFailed: number
  failedBookingIds: string[]
  refundsProcessed: number
  refundsFailed: number
  /** Bookings whose guest an email or text really reached (BK-089). */
  customersNotified: number
  /** Cancelled bookings no email or text reached, so staff must ring them (BK-089). */
  notReachedBookingIds?: string[]
  /** Tickets paid at the bar that a person must hand back (BK-135). Ids and amounts only. */
  barRefundsOwed: Array<{ bookingId: string; paymentId: string; amount: number; method: string | null }>
}

/**
 * One manager alert per cancelled event listing the bar payments to hand back (BK-135). Ids,
 * amounts and methods only. Never throws.
 */
async function alertBarRefundsOwed(
  db: ReturnType<typeof createAdminClient>,
  input: { eventId: string; eventName: string; owed: EventCancellationResult['barRefundsOwed'] }
): Promise<void> {
  try {
    const total = Math.round(input.owed.reduce((sum, row) => sum + row.amount, 0) * 100) / 100
    const methodText = (method: string | null) => (method === 'card_terminal' ? 'card' : method === 'cash' ? 'cash' : 'at the bar')
    await alertMoneyNeedsAPerson(db, {
      domain: 'event_bookings',
      bookingId: input.eventId,
      kind: 'event_cancelled_bar_refunds',
      title: `Cancelled event: ${formatPounds(total)} paid at the bar to hand back`,
      summary: `${input.eventName || 'The cancelled event'} had ${input.owed.length} ${input.owed.length === 1 ? 'payment' : 'payments'} taken at the bar, in cash or on the card terminal. PayPal cannot return those, so hand each one back and record it with Record cash or card refund on the booking. The guests have been told we will be in touch about it.`,
      path: `/events/${input.eventId}`,
      // Cash and card taken at the bar: nothing is wrong with PayPal.
      subjectTag: 'REFUNDS TO HAND BACK',
      context: Object.fromEntries(input.owed.map((row, index) => [
        `Booking ${index + 1}`,
        `${row.bookingId}: ${formatPounds(row.amount)} (${methodText(row.method)})`,
      ])),
    })
  } catch (error) {
    logger.error('Could not send the alert for bar payments owed on a cancelled event', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId: input.eventId, count: input.owed.length },
    })
  }
}

/**
 * The staff warning for bookings an event cancellation could not cancel, or null when there
 * are none. Shown in the cancellation job's result and recorded on its audit row.
 */
export function describeUncancelledBookings(bookingsFailed: number): string | null {
  if (bookingsFailed <= 0) return null
  if (bookingsFailed === 1) {
    return '1 booking could not be cancelled and its guest was not told. Cancel it individually from the event page.'
  }
  return `${bookingsFailed} bookings could not be cancelled and their guests were not told. Cancel them individually from the event page.`
}

/**
 * Format event date/time for SMS display in London timezone.
 *
 * The date and time columns hold a London wall clock reading, so they are resolved with
 * `whenLondonClockReaches` rather than parsed. `new Date('2026-09-16T19:00:00')` is read as UTC
 * on the production server, which told guests a British Summer Time event ran an hour later
 * than it does.
 */
function formatEventDateForSms(date: string, time: string): string {
  try {
    const iso = resolveEventStartIso({ date, time })
    return formatEventWhenCompactLondon(iso) ?? 'the scheduled date'
  } catch {
    return 'the scheduled date'
  }
}
