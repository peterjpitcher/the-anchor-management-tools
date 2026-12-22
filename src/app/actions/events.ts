'use server'

import { z } from 'zod'
import { retiredKeywordTierError } from '@/lib/event-seo/website-parity'
import { revalidatePath, revalidateTag } from 'next/cache'
import { logAuditEvent } from './audit'
import type { Event } from '@/types/database'
import { checkUserPermission } from '@/app/actions/rbac'
import { EventService, eventSchema, CreateEventInput, UpdateEventInput } from '@/services/events'
import { createClient } from '@/lib/supabase/server' // Required for getting user in action
import { createAdminClient } from '@/lib/supabase/admin'
import { londonLocalInputToUtcIso } from '@/lib/dateUtils'
import {
  deletePubOpsEventCalendarEntryByEventId,
  syncPubOpsEventCalendarByEventId,
} from '@/lib/google-calendar-events'
import { logger } from '@/lib/logger'
import { buildKeywordsUnion } from '@/lib/keywords'
import { normalizeEventPricingFields } from '@/lib/events/pricing'
import { jobQueue } from '@/lib/unified-job-queue'
import { diffEventSnapshots, type EventChangeSnapshot } from '@/lib/events/event-change-guard'
import { describeEventChangeRefusal } from '@/lib/events/event-change-refusal'
import {
  getErrorMessage,
} from '@/lib/events/booking-action-helpers'

type CreateEventResult = { error: string; fieldErrors?: Record<string, string> } | { success: true; data: Event; warning?: string }
function eventValidationFailure(error: z.ZodError): { error: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {}
  const messages = error.errors.map(issue => {
    const field = (issue.path ?? []).join('.')
    if (field && !fieldErrors[field]) fieldErrors[field] = issue.message
    const label = field.replace(/_/g, ' ')
    return label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${issue.message}` : issue.message
  })
  return { error: messages.join('; '), fieldErrors }
}

type EventFaqInput = NonNullable<CreateEventInput['faqs']>[number]
type PreparedEventData = Partial<CreateEventInput> & { faqs?: EventFaqInput[] }


const stringArrayFormFieldSchema = z.array(z.string().trim().min(1).max(300)).max(50)
const eventFaqFormFieldSchema = z.array(z.object({
  question: z.string().trim().min(1).max(300),
  answer: z.string().trim().min(1).max(2000),
  sort_order: z.number().int().min(0).max(1000).optional(),
})).max(25)

function parseJsonFormField<T>(
  rawValue: FormDataEntryValue | undefined,
  schema: z.ZodType<T>,
  fallback: T,
  fieldName: string
): T {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    return fallback
  }

  try {
    const parsed = JSON.parse(rawValue)
    const result = schema.safeParse(parsed)
    if (result.success) {
      return result.data
    }
    logger.warn('Invalid JSON form field in event payload', {
      metadata: {
        fieldName,
        issue: result.error.issues[0]?.message,
      },
    })
    return fallback
  } catch (error) {
    logger.warn('Failed to parse JSON form field in event payload', {
      metadata: {
        fieldName,
        error: error instanceof Error ? error.message : String(error),
      },
    })
    return fallback
  }
}

// Helper to extract event data from FormData and apply category defaults
async function prepareEventDataFromFormData(formData: FormData, _existingEventId?: string | null): Promise<PreparedEventData> {
  const supabase = await createClient(); // For fetching category defaults

  const categoryId = formData.get('category_id') as string || null;
  let categoryDefaults: Partial<CreateEventInput> = {};
  let categorySlug: string | null = null;

  if (categoryId) {
    const { data: category } = await supabase
      .from('event_categories')
      .select(`
        slug,
        default_start_time,
        default_end_time,
        default_duration_minutes,
        default_doors_time,
        default_last_entry_time,
        default_capacity,
        default_price,
        default_is_free,
        default_booking_mode,
        default_payment_mode,
        short_description,
        long_description,
        highlights,
        primary_keywords,
        secondary_keywords,
        local_seo_keywords,
        keywords,
        image_alt_text,
        cancellation_policy,
        accessibility_notes,
        meta_title,
        meta_description,
        default_image_url,
        poster_image_url,
        thumbnail_image_url,
        promo_video_url,
        highlight_video_urls,
        gallery_image_urls,
        default_performer_type,
        default_performer_name,
        default_event_status,
        default_booking_url,
        default_promo_sms_enabled,
        default_bookings_enabled,
        faqs
      `)
      .eq('id', categoryId)
      .single();

    if (category) {
      categorySlug = category.slug || null;
      categoryDefaults = {
        time: category.default_start_time,
        end_time: category.default_end_time,
        duration_minutes: category.default_duration_minutes,
        doors_time: category.default_doors_time,
        last_entry_time: category.default_last_entry_time,
        capacity: category.default_capacity,
        price: category.default_price,
        is_free: category.default_is_free,
        booking_mode: category.default_booking_mode,
        payment_mode: category.default_payment_mode,
        short_description: category.short_description,
        long_description: category.long_description,
        highlights: category.highlights,
        primary_keywords: category.primary_keywords,
        secondary_keywords: category.secondary_keywords,
        local_seo_keywords: category.local_seo_keywords,
        keywords: category.keywords,
        image_alt_text: category.image_alt_text,
        cancellation_policy: category.cancellation_policy,
        accessibility_notes: category.accessibility_notes,
        meta_title: category.meta_title,
        meta_description: category.meta_description,
        hero_image_url: category.default_image_url,
        poster_image_url: category.poster_image_url || category.default_image_url,
        thumbnail_image_url: category.thumbnail_image_url || category.default_image_url,
        promo_video_url: category.promo_video_url,
        highlight_video_urls: category.highlight_video_urls,
        gallery_image_urls: category.gallery_image_urls,
        performer_type: category.default_performer_type,
        performer_name: category.default_performer_name,
        event_status: category.default_event_status || 'scheduled',
        booking_url: category.default_booking_url,
        promo_sms_enabled: category.default_promo_sms_enabled,
        bookings_enabled: category.default_bookings_enabled,
        faqs: Array.isArray(category.faqs) ? category.faqs : []
      };
    }
  }

  const rawData = Object.fromEntries(formData.entries());
  const rawIsFree = rawData.is_free
  const isFree =
    rawIsFree === undefined
      ? categoryDefaults.is_free ?? false
      : rawIsFree === 'true'

  const bookingModeInput = rawData.booking_mode
  const bookingMode: CreateEventInput['booking_mode'] =
    bookingModeInput === 'table' ||
    bookingModeInput === 'general' ||
    bookingModeInput === 'mixed' ||
    bookingModeInput === 'communal'
      ? bookingModeInput
      : categoryDefaults.booking_mode || 'table'

  // Handle specific fields from form data
  const data: Partial<CreateEventInput> = {
    name: rawData.name as string,
    date: rawData.date as string,
    time: rawData.time as string || categoryDefaults.time,
    ...(rawData.capacity !== undefined && rawData.capacity !== null
      ? { capacity: rawData.capacity === '' ? null : Number(rawData.capacity) }
      : !_existingEventId && bookingMode === 'general' && categoryDefaults.capacity
        ? { capacity: categoryDefaults.capacity }
      : {}),
    ...(rawData.seated_capacity !== undefined && rawData.seated_capacity !== null
      ? { seated_capacity: rawData.seated_capacity === '' ? null : Number(rawData.seated_capacity) || null }
      : {}),
    ...(rawData.standing_capacity !== undefined && rawData.standing_capacity !== null
      ? { standing_capacity: rawData.standing_capacity === '' ? null : Number(rawData.standing_capacity) }
      : {}),
    ...(rawData.payment_mode && ['free', 'cash_only', 'prepaid'].includes(rawData.payment_mode as string)
      ? { payment_mode: rawData.payment_mode as 'free' | 'cash_only' | 'prepaid' }
      : categoryDefaults.payment_mode
        ? { payment_mode: categoryDefaults.payment_mode }
        : {}),
    booking_mode: bookingMode,
    event_type: categorySlug,
    category_id: categoryId,
    short_description: rawData.short_description as string || categoryDefaults.short_description || null,
    long_description: rawData.long_description as string || categoryDefaults.long_description || null,
    brief: (rawData.brief as string)?.trim() || null,
    highlights: parseJsonFormField(rawData.highlights, stringArrayFormFieldSchema, categoryDefaults.highlights || [], 'highlights'),
    keywords: parseJsonFormField(rawData.keywords, stringArrayFormFieldSchema, categoryDefaults.keywords || [], 'keywords'),
    primary_keywords: parseJsonFormField(rawData.primary_keywords, stringArrayFormFieldSchema, categoryDefaults.primary_keywords || [], 'primary_keywords'),
    secondary_keywords: parseJsonFormField(rawData.secondary_keywords, stringArrayFormFieldSchema, categoryDefaults.secondary_keywords || [], 'secondary_keywords'),
    local_seo_keywords: parseJsonFormField(rawData.local_seo_keywords, stringArrayFormFieldSchema, categoryDefaults.local_seo_keywords || [], 'local_seo_keywords'),
    image_alt_text: rawData.image_alt_text as string || categoryDefaults.image_alt_text || null,
    social_copy_whatsapp: rawData.social_copy_whatsapp as string || null,
    previous_event_summary: rawData.previous_event_summary as string || null,
    attendance_note: rawData.attendance_note as string || null,
    cancellation_policy: rawData.cancellation_policy as string || categoryDefaults.cancellation_policy || null,
    accessibility_notes: rawData.accessibility_notes as string || categoryDefaults.accessibility_notes || null,
    slug: (rawData.slug as string)?.trim() || null,
    meta_title: rawData.meta_title as string || categoryDefaults.meta_title || null,
    meta_description: rawData.meta_description as string || categoryDefaults.meta_description || null,
    end_time: rawData.end_time as string || categoryDefaults.end_time || null,
    duration_minutes: (rawData.duration_minutes as string) ? Number(rawData.duration_minutes) : categoryDefaults.duration_minutes || null,
    doors_time: rawData.doors_time as string || categoryDefaults.doors_time || null,
    last_entry_time: rawData.last_entry_time as string || categoryDefaults.last_entry_time || null,
    event_status: rawData.event_status as string || categoryDefaults.event_status || 'scheduled',
    performer_name: rawData.performer_name as string || categoryDefaults.performer_name || null,
    performer_type: rawData.performer_type as string || categoryDefaults.performer_type || null,
    price: (rawData.price as string) ? Number(rawData.price) : categoryDefaults.price || 0,
    ...(rawData.online_discount_type === 'fixed' || rawData.online_discount_type === 'percent'
      ? { online_discount_type: rawData.online_discount_type as 'fixed' | 'percent' }
      : { online_discount_type: null }),
    ...(rawData.online_discount_value !== undefined
      ? { online_discount_value: rawData.online_discount_value === '' ? null : Number(rawData.online_discount_value) }
      : {}),
    is_free: isFree,
    booking_url: rawData.booking_url as string || categoryDefaults.booking_url || null,
    hero_image_url: rawData.hero_image_url as string || categoryDefaults.hero_image_url || null,
    thumbnail_image_url: rawData.thumbnail_image_url as string || categoryDefaults.thumbnail_image_url || null,
    poster_image_url: rawData.poster_image_url as string || categoryDefaults.poster_image_url || null,
    promo_video_url: rawData.promo_video_url as string || categoryDefaults.promo_video_url || null,
    highlight_video_urls: parseJsonFormField(rawData.highlight_video_urls, stringArrayFormFieldSchema, categoryDefaults.highlight_video_urls || [], 'highlight_video_urls'),
    gallery_image_urls: parseJsonFormField(rawData.gallery_image_urls, stringArrayFormFieldSchema, categoryDefaults.gallery_image_urls || [], 'gallery_image_urls'),
    promo_sms_enabled: rawData.promo_sms_enabled === 'true' ? true : rawData.promo_sms_enabled === 'false' ? false : categoryDefaults.promo_sms_enabled ?? true,
    bookings_enabled: rawData.bookings_enabled === 'true' ? true : rawData.bookings_enabled === 'false' ? false : categoryDefaults.bookings_enabled ?? true,
    // Only when the form sends it: '' follows the category, so an older caller changes nothing.
    ...(typeof rawData.marketing_checklist_enabled === 'string'
      ? {
          marketing_checklist_enabled:
            rawData.marketing_checklist_enabled === 'true' ? true : rawData.marketing_checklist_enabled === 'false' ? false : null
        }
      : {}),
    // London wall-time (from the datetime-local input) → UTC ISO instant, or null when blank.
    booking_cutoff_at: londonLocalInputToUtcIso(typeof rawData.booking_cutoff_at === 'string' ? rawData.booking_cutoff_at : '')
  };

  const pricing = normalizeEventPricingFields({
    price: data.price,
    online_discount_type: data.online_discount_type,
    online_discount_value: data.online_discount_value,
    is_free: data.is_free,
    payment_mode: data.payment_mode,
  })
  data.price = pricing.price
  data.online_discount_type = pricing.online_discount_type
  data.online_discount_value = pricing.online_discount_value
  data.is_free = pricing.is_free
  data.payment_mode = pricing.payment_mode

  // Ordinary drawer edits must not overwrite settings owned by the Tickets tab.
  if (_existingEventId && !formData.has('price') && !formData.has('payment_mode')) {
    delete data.price
    delete data.is_free
    delete data.payment_mode
    delete data.online_discount_type
    delete data.online_discount_value
  }

  // Derive flat keywords as union of three tiers (primary > secondary > local)
  const primaryKw = (data.primary_keywords as string[]) || [];
  const secondaryKw = (data.secondary_keywords as string[]) || [];
  const localKw = (data.local_seo_keywords as string[]) || [];
  if (primaryKw.length > 0 || secondaryKw.length > 0 || localKw.length > 0) {
    data.keywords = buildKeywordsUnion(primaryKw, secondaryKw, localKw);
  }

  // Handle FAQs — undefined means "not provided, preserve existing"; array means "replace with these"
  const faqsJson = formData.get('faqs') as string | null;
  if (faqsJson !== null) {
    data.faqs = parseJsonFormField(faqsJson, eventFaqFormFieldSchema, [], 'faqs')
  } else if (!_existingEventId && categoryDefaults.faqs) {
    data.faqs = categoryDefaults.faqs
  }
  // If faqsJson was null (not in FormData), data.faqs remains undefined — service layer will skip FAQ replacement

  return data as PreparedEventData;
}

export async function createEvent(formData: FormData): Promise<CreateEventResult> {
  try {
    const supabase = await createClient();
    const [canManageEvents, { data: { user }, error: authError }] = await Promise.all([
      checkUserPermission('events', 'manage'),
      supabase.auth.getUser(),
    ]);

    if (!canManageEvents) {
      return { error: 'Insufficient permissions to create events' };
    }
    if (authError || !user) {
      return { error: 'Unauthorized' };
    }

    const rawData = await prepareEventDataFromFormData(formData);
    const retiredKeywords = retiredKeywordTierError({
      primary: rawData.primary_keywords as string[] | undefined,
      secondary: rawData.secondary_keywords as string[] | undefined,
      local: rawData.local_seo_keywords as string[] | undefined,
    })
    if (retiredKeywords) return { error: retiredKeywords };
    const validationResult = eventSchema.safeParse(rawData);

    if (!validationResult.success) {
      return eventValidationFailure(validationResult.error);
    }

    const { marketingLinksWarning, ...event } = await EventService.createEvent(validationResult.data as CreateEventInput);

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'create',
      resource_type: 'event',
      resource_id: event.id,
      operation_status: 'success',
      additional_info: {
        eventName: event.name,
        eventDate: event.date,
        slug: event.slug
      }
    });

    // Push the new event to the Pub Ops Google Calendar immediately so it does not
    // have to wait for the first booking, an edit, or the reconciliation cron.
    await syncPubOpsEventCalendarByEventId(createAdminClient(), event.id, {
      context: 'event_created',
    })

    revalidatePath('/events');
    revalidateTag('dashboard', { expire: 0 })
    return { success: true, data: event as Event, warning: marketingLinksWarning || undefined };
  } catch (error: unknown) {
    logger.error('Unexpected error creating event', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'An unexpected error occurred') };
  }
}

// ─── Update Event ───────────────────────────────────────────────────────────

export async function updateEvent(id: string, formData: FormData) {
  try {
    const supabase = await createClient();
    const [canManageEvents, { data: { user }, error: authError }] = await Promise.all([
      checkUserPermission('events', 'manage'),
      supabase.auth.getUser(),
    ]);

    if (!canManageEvents) {
      return { error: 'Insufficient permissions to update events' };
    }
    if (authError || !user) {
      return { error: 'Unauthorized' };
    }

    const rawData = await prepareEventDataFromFormData(formData, id); // Pass existingEventId if needed
    const retiredKeywords = retiredKeywordTierError({
      primary: rawData.primary_keywords as string[] | undefined,
      secondary: rawData.secondary_keywords as string[] | undefined,
      local: rawData.local_seo_keywords as string[] | undefined,
    })
    if (retiredKeywords) return { error: retiredKeywords };

    // For updates, we allow partial data, but still validate if fields are present
    const validationResult = eventSchema.partial().safeParse(rawData);
    if (!validationResult.success) {
      return eventValidationFailure(validationResult.error);
    }

    // Cancelling and postponing have their own confirm step (event-lifecycle.ts). Any other change
    // that affects booked guests comes back with a summary for a manager to confirm, and is saved
    // only when the drawer sends it again with confirmed_changes (BK-026, BK-036; D8, D9).
    const confirmedChanges = formData.get('confirmed_changes') === 'true'
    let eventResult: Awaited<ReturnType<typeof EventService.updateEvent>>
    try {
      eventResult = await EventService.updateEvent(id, validationResult.data as UpdateEventInput, { confirmedChanges })
    } catch (error) {
      const refusal = describeEventChangeRefusal(error)
      if (refusal) return refusal
      throw error
    }

    // Extract old values and marketing warning returned by the service
    const { _oldDate, _oldTime, _oldName, _oldStatus, _before, _impact, _warnings, marketingLinksWarning, ...event } = eventResult
    const warnings = marketingLinksWarning ? [marketingLinksWarning] : []
    warnings.push(..._warnings)

    // What changed, before and after, so a dispute about a price or a date can be answered from
    // the log (BK-139). Flagged when the event already had bookings.
    const changes = diffEventSnapshots(_before, event as EventChangeSnapshot)
    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'update',
      resource_type: 'event',
      resource_id: event.id,
      operation_status: 'success',
      ...(changes ?? {}),
      additional_info: {
        eventName: event.name,
        eventDate: event.date,
        slug: event.slug,
        changed_after_first_booking: Boolean(changes) && _impact.activeBookings > 0,
        active_bookings: _impact.activeBookings,
        confirmed_by_manager: confirmedChanges,
      }
    });

    // Detect date/time change and queue reschedule notifications.
    const newDate = validationResult.data.date
    const newTime = validationResult.data.time
    const dateChanged =
      (newDate && newDate !== _oldDate) || (newTime && newTime !== _oldTime)

    if (dateChanged) {
      const enqueueResult = await jobQueue.enqueue(
        'send_event_reschedule_notifications',
        {
          eventId: id,
          eventName: event.name || _oldName || 'your event',
          oldDate: _oldDate,
          oldTime: _oldTime,
          newDate: newDate || _oldDate || '',
          newTime: newTime || _oldTime || '',
          userId: user.id,
        },
        {
          priority: 20,
          maxAttempts: 3,
          unique: `event_reschedule:${id}:${_oldDate ?? ''}:${_oldTime ?? ''}:${newDate ?? ''}:${newTime ?? ''}`,
        },
      )

      if (!enqueueResult.success) {
        logger.error('Failed to queue event reschedule notifications', {
          metadata: { eventId: id, error: enqueueResult.error },
        })
        warnings.push('Event saved, but reschedule notifications could not be queued.')
      }
    }

    await syncPubOpsEventCalendarByEventId(createAdminClient(), id, {
      context: 'event_updated',
    })

    revalidatePath('/events');
    revalidatePath(`/events/${id}`);
    revalidatePath(`/events/${id}/edit`);
    revalidateTag('dashboard', { expire: 0 })
    return { success: true, data: event as Event, warning: warnings.length > 0 ? warnings.join(' ') : undefined };
  } catch (error: unknown) {
    logger.error('Unexpected error updating event', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId: id },
    })
    return { error: getErrorMessage(error, 'An unexpected error occurred') };
  }
}

export async function deleteEvent(id: string) {
  try {
    const supabase = await createClient();
    const [canDeleteEvents, canManageEvents, { data: { user }, error: authError }] = await Promise.all([
      checkUserPermission('events', 'delete'),
      checkUserPermission('events', 'manage'),
      supabase.auth.getUser(),
    ]);

    if (!canDeleteEvents && !canManageEvents) {
      return { error: 'Insufficient permissions to delete events' };
    }
    if (authError || !user) {
      return { error: 'Unauthorized' };
    }

    const result = await EventService.deleteEvent(id);

    if ('error' in result) {
      return { error: result.error }
    }

    const event = result

    await logAuditEvent({
      user_id: user.id,
      user_email: user.email,
      operation_type: 'delete',
      resource_type: 'event',
      resource_id: id,
      operation_status: 'success',
      additional_info: {
        eventName: event.name,
        eventDate: event.date
      }
    });

    await deletePubOpsEventCalendarEntryByEventId(id, {
      context: 'event_deleted',
    })

    revalidatePath('/events');
    revalidateTag('dashboard', { expire: 0 })
    return { success: true };
  } catch (error: unknown) {
    logger.error('Unexpected error deleting event', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId: id },
    })
    return { error: getErrorMessage(error, 'An unexpected error occurred') };
  }
}

export async function getEventById(eventId: string): Promise<{ data?: Event | null, error?: string }> {
  try {
    const data = await EventService.getEventById(eventId);
    return { data };
  } catch (error: unknown) {
    logger.error('Error fetching event by ID', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { eventId },
    })
    return { error: getErrorMessage(error, 'Failed to fetch event') };
  }
}

export async function getEvents(options?: {
  status?: 'all' | 'scheduled' | 'cancelled' | 'postponed' | 'rescheduled' | 'sold_out';
  searchTerm?: string;
  page?: number;
  pageSize?: number;
  orderBy?: string;
  orderAsc?: boolean;
  dateFrom?: string;
  dateTo?: string;
  categoryId?: string;
}): Promise<{ data?: (Event & { booked_count: number; link_clicks: number })[], pagination?: { totalCount: number, currentPage: number, pageSize: number, totalPages: number }, error?: string }> {
  try {
    const { events, pagination } = await EventService.getEvents(options);
    return { data: events as (Event & { booked_count: number; link_clicks: number })[], pagination };
  } catch (error: unknown) {
    logger.error('Error fetching events', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return { error: getErrorMessage(error, 'Failed to fetch events') };
  }
}
