import { NextRequest } from 'next/server';
import { onlineBookingClosedReason } from '@/lib/events/bookable'
import { resolveMovedEventSlug } from '@/lib/events/slug-redirect'
import { createAdminClient } from '@/lib/supabase/admin';
import { loadEventIdsClosedByWholePubHire } from '@/services/private-bookings/night-clashes';
import { withApiAuth, createApiResponse, createErrorResponse, createCorsPreflightResponse } from '@/lib/api/auth';
import { eventToSchema } from '@/lib/api/schema';
import { EVENT_DETAIL_COLUMNS } from '@/lib/api/event-columns';
import { buildEventImageFields } from '@/lib/api/eventImageFields';
import { buildShortLinkUrl } from '@/lib/short-links/base-url';
import { isShortLinkVariant } from '@/lib/short-links/variants';
import { resolveEventPaymentMode, resolveEventPriceAmount } from '@/lib/events/pricing';
import { EVENT_MARKETING_CHANNEL_MAP, isEventMarketingQrChannel, type EventMarketingChannelKey } from '@/lib/event-marketing-links';
import { eventTicketTypesEnabled, type EventTicketTypeDTO } from '@/lib/events/ticket-types';
import { loadEventTicketTypeDTOs } from '@/lib/events/ticket-type-queries';
import { requiresGuestDetails } from '@/lib/events/booking-questions';
import { loadSeriesWhatsAppGroupLinksByCategory } from '@/lib/events/series-data';
import { logger } from '@/lib/logger';

/**
 * The WhatsApp group link a dated event shows: the one on the active repeating night in its
 * category. Optional display only, so a failed read leaves the link off rather than failing the
 * whole response.
 */
async function loadWhatsAppGroupLinks(supabase: ReturnType<typeof createAdminClient>): Promise<Map<string, string>> {
  try {
    return await loadSeriesWhatsAppGroupLinksByCategory(supabase)
  } catch (error) {
    logger.warn('Failed to load repeating-night WhatsApp links for events', {
      metadata: { error: error instanceof Error ? error.message : String(error) },
    })
    return new Map()
  }
}

type EventFaqRow = {
  sort_order: number | null;
};

type EventCategoryRow = {
  id: string
  name: string | null
  description: string | null
  color: string | null
  icon: string | null
  slug: string | null
}

type EventMessageTemplateRow = {
  template_type: string;
  content: string | null;
};

type EventCapacityRow = {
  event_id: string
  capacity: number | null
  communal_seated_capacity: number | null
  standing_capacity: number | null
  seats_remaining: number | null
  seated_remaining: number | null
  standing_remaining: number | null
  total_remaining: number | null
  is_full: boolean
}

type EventShortLinkRow = {
  short_code: string
  destination_url: string | null
  updated_at: string | null
  metadata: {
    channel?: string | null
    utm_variant?: boolean | null
  } | null
}

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return withApiAuth(async (_req, _apiKey) => {
    const params = await context.params;
    const supabase = createAdminClient();

    // Check if id is a UUID pattern
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.id);
    const lookupById = async (id: string) =>
      supabase.from('events').select(EVENT_DETAIL_COLUMNS).eq('id', id).maybeSingle();
    const lookupBySlug = async (slug: string) =>
      supabase.from('events').select(EVENT_DETAIL_COLUMNS).eq('slug', slug).maybeSingle();

    let event: Record<string, any> | null = null;

    if (isUUID) {
      const { data, error } = await lookupById(params.id);
      if (error) {
        return createErrorResponse('Failed to load event details', 'DATABASE_ERROR', 500);
      }
      event = (data as Record<string, any> | null) ?? null;
    } else {
      const { data: slugData, error: slugError } = await lookupBySlug(params.id);
      if (slugError) {
        return createErrorResponse('Failed to load event details', 'DATABASE_ERROR', 500);
      }
      event = (slugData as Record<string, any> | null) ?? null;

      // A non-UUID that doesn't match a slug is simply not found — fall through to 404.
      // Don't fall back to an id lookup: events.id is a uuid column, so a slug value
      // ("bingo-2026-04-29") raises "invalid input syntax for type uuid" and would
      // surface a wrong 500 for what is really a missing event.
    }

    if (!event) {
      // BK-192: an old address still finds its event, or the next night in its series. Still a
      // 404, so the live website keeps showing 'not found' until it reads moved_to and redirects.
      const movedTo = isUUID ? null : await resolveMovedEventSlug(supabase, params.id);
      return createErrorResponse('Event not found', 'NOT_FOUND', 404, movedTo ? { moved_to: movedTo } : undefined);
    }

    // A draft is not public yet: answer as if it did not exist, by id or by slug.
    if (event.event_status === 'draft') {
      return createErrorResponse('Event not found', 'NOT_FOUND', 404);
    }

    const eventId: string = event.id;

    // Everything below depends only on the event, so the reads run together rather than one
    // after another. Each keeps the failure handling it had when they ran in sequence.
    const [
      categoryResult,
      faqsResult,
      messageTemplatesResult,
      shortLinksResult,
      capacityResult,
      closedByWholePubHire,
      whatsappGroupLinks,
      ticketTypes,
    ] = await Promise.all([
      event.category_id
        ? supabase
            .from('event_categories')
            .select('id, name, description, color, icon, slug')
            .eq('id', event.category_id)
            .maybeSingle<EventCategoryRow>()
        : Promise.resolve({ data: null, error: null }),
      supabase
        .from('event_faqs')
        .select('id, question, answer, sort_order')
        .eq('event_id', eventId)
        .order('sort_order', { ascending: true }),
      supabase
        .from('event_message_templates')
        .select('template_type, content')
        .eq('event_id', eventId),
      supabase
        .from('short_links')
        .select('short_code, destination_url, updated_at, metadata')
        .contains('metadata', { event_id: eventId }),
      supabase.rpc('get_event_capacity_snapshot_v05', { p_event_ids: [eventId] }),
      // Owner decision D24: a whole-pub private hire stops ticket sales for an event it overlaps.
      loadEventIdsClosedByWholePubHire([eventId], supabase),
      loadWhatsAppGroupLinks(supabase),
      // Multiple ticket options (feature-flagged). Omit the field entirely when the
      // flag is off so the website contract is byte-for-byte unchanged pre-launch.
      loadTicketTypes(supabase, eventId, event),
    ]);

    if (categoryResult.error) {
      return createErrorResponse('Failed to load event category', 'DATABASE_ERROR', 500);
    }
    const category: EventCategoryRow | null = (categoryResult.data as EventCategoryRow | null) ?? null;

    let faqs: EventFaqRow[] = [];
    if (faqsResult.error) {
      console.error('[events:id] failed to load event FAQs', faqsResult.error);
    } else if (Array.isArray(faqsResult.data)) {
      faqs = faqsResult.data as EventFaqRow[];
    }

    let messageTemplatesRows: EventMessageTemplateRow[] = [];
    if (messageTemplatesResult.error) {
      console.error('[events:id] failed to load event message templates', messageTemplatesResult.error);
    } else if (Array.isArray(messageTemplatesResult.data)) {
      messageTemplatesRows = messageTemplatesResult.data as EventMessageTemplateRow[];
    }

    let marketingShortLinks: EventShortLinkRow[] = [];
    if (shortLinksResult.error) {
      console.error('[events:id] failed to load marketing short links', shortLinksResult.error);
    } else if (Array.isArray(shortLinksResult.data)) {
      marketingShortLinks = shortLinksResult.data as EventShortLinkRow[];
    }

    const sortedFaqs = [...faqs].sort(
      (a: EventFaqRow, b: EventFaqRow) => (a.sort_order || 0) - (b.sort_order || 0)
    );

    const customMessages = messageTemplatesRows.reduce(
      (acc, template) => {
        acc[template.template_type] = template.content;
        return acc;
      },
      {} as Record<string, string | null>
    );

    const lastUpdated = event.updated_at || event.created_at;
    const { data: capacityRows, error: capacityError } = capacityResult
    if (capacityError || !Array.isArray(capacityRows) || capacityRows.length === 0) {
      return createErrorResponse('Event availability is temporarily unavailable', 'AVAILABILITY_UNAVAILABLE', 503)
    }
    const capacityRow = capacityRows[0] as EventCapacityRow
    const whatsappGroupUrl = event.category_id ? whatsappGroupLinks.get(event.category_id) ?? null : null
    const seatsRemaining = capacityRow.seats_remaining
    const seatedRemaining = capacityRow.seated_remaining
    const standingRemaining = capacityRow.standing_remaining
    const totalRemaining = capacityRow.total_remaining ?? seatsRemaining
    const isFull = capacityRow.is_full

    const price = resolveEventPriceAmount(event)
    const paymentMode = resolveEventPaymentMode(event)

    const facebookShortLinkRow = resolveMarketingShortLinkRow(marketingShortLinks, 'facebook');
    const linkInBioShortLinkRow = resolveMarketingShortLinkRow(marketingShortLinks, 'lnk_bio');
    const googleBusinessProfileShortLinkRow = resolveMarketingShortLinkRow(marketingShortLinks, 'google_business_profile');
    const metaAdsShortLinkRow = resolveMarketingShortLinkRow(marketingShortLinks, 'meta_ads');
    const facebookShortLink = formatMarketingShortLink(facebookShortLinkRow);
    const linkInBioShortLink = formatMarketingShortLink(linkInBioShortLinkRow);
    const googleBusinessProfileShortLink = formatMarketingShortLink(googleBusinessProfileShortLinkRow);
    const metaAdsShortLink = formatMarketingShortLink(metaAdsShortLinkRow);
    const marketingShortLinksByChannel = buildMarketingShortLinkMap(marketingShortLinks);
    const marketingDestinationUrlsByChannel = buildMarketingDestinationUrlMap(marketingShortLinks);
    const qrShortLinksByChannel = Object.fromEntries(
      Object.entries(marketingShortLinksByChannel).filter(([channel]) => {
        const config = EVENT_MARKETING_CHANNEL_MAP.get(channel as EventMarketingChannelKey);
        return config ? isEventMarketingQrChannel(config) : false;
      })
    );
    const ctaLinks = {
      ...marketingShortLinksByChannel,
      facebook: facebookShortLink,
      instagram: linkInBioShortLink,
      google_business_profile: googleBusinessProfileShortLink,
      gbp: googleBusinessProfileShortLink,
      meta_ads: metaAdsShortLink,
    };

    // Add extended details with all SEO fields
    const extendedEvent = {
      id: event.id,
      slug: event.slug,
      brief: event.brief || null,
      event_type: category?.slug ?? event.event_type ?? null,
      date: event.date,
      time: event.time,
      end_time: event.end_time || null,
      doors_time: event.doors_time || null,
      duration_minutes: event.duration_minutes || null,
      last_entry_time: event.last_entry_time || null,
      event_status: event.event_status,
      bookingUrl: event.booking_url || null,
      booking_url: event.booking_url || null,
      // From the repeating night in the same category; null when it has none.
      whatsappGroupUrl,
      facebookShortLink: facebookShortLink,
      facebook_short_link: facebookShortLink,
      linkInBioShortLink: linkInBioShortLink,
      link_in_bio_short_link: linkInBioShortLink,
      googleBusinessProfileShortLink: googleBusinessProfileShortLink,
      google_business_profile_short_link: googleBusinessProfileShortLink,
      metaAdsShortLink: metaAdsShortLink,
      meta_ads_short_link: metaAdsShortLink,
      metaAdsDestinationUrl: metaAdsShortLinkRow?.destination_url || null,
      meta_ads_destination_url: metaAdsShortLinkRow?.destination_url || null,
      printedMenuShortLink: marketingShortLinksByChannel.printed_menu || null,
      printed_menu_short_link: marketingShortLinksByChannel.printed_menu || null,
      gameSheetShortLink: marketingShortLinksByChannel.game_sheet || null,
      game_sheet_short_link: marketingShortLinksByChannel.game_sheet || null,
      inGameScreenShortLink: marketingShortLinksByChannel.in_game_screen || null,
      in_game_screen_short_link: marketingShortLinksByChannel.in_game_screen || null,
      venueScreenShortLink: marketingShortLinksByChannel.venue_screen || null,
      venue_screen_short_link: marketingShortLinksByChannel.venue_screen || null,
      marketingShortLinks: marketingShortLinksByChannel,
      marketing_short_links: marketingShortLinksByChannel,
      marketingDestinationUrls: marketingDestinationUrlsByChannel,
      marketing_destination_urls: marketingDestinationUrlsByChannel,
      qrShortLinks: qrShortLinksByChannel,
      qr_short_links: qrShortLinksByChannel,
      ctaLinks,
      cta_links: ctaLinks,
      booking_mode: ['table', 'general', 'mixed', 'communal'].includes(String(event.booking_mode))
        ? event.booking_mode
        : 'table',
      payment_mode: paymentMode,
      price,
      // Only present when the flag is on AND the event has active types (else omitted).
      ...(ticketTypes ? { ticket_types: ticketTypes } : {}),
      ticket_price: event.price ?? null,
      price_per_seat: event.price_per_seat ?? null,
      online_discount_type: event.online_discount_type ?? null,
      online_discount_value: event.online_discount_value ?? null,
      online_discount_ends_at: event.online_discount_ends_at ?? null,
      booking_questions: event.booking_questions ?? [],
      // Whether to ask for each ticket's name and answers: the event's own setting (BK-014). The
      // website reads this instead of working the rule out itself.
      guest_details_required: requiresGuestDetails(event),
      is_free: event.is_free === true,
      capacity: capacityRow.capacity,
      seated_capacity: capacityRow.communal_seated_capacity ?? null,
      standing_capacity: capacityRow.standing_capacity ?? 0,
      seats_remaining: seatsRemaining,
      seated_remaining: seatedRemaining,
      standing_remaining: standingRemaining,
      total_remaining: totalRemaining,
      is_full: isFull,
      // The waiting list was removed (owner decision D11, BK-138). Still sent, as false, so the live
      // website hides its join form until its own release ships.
      waitlist_enabled: false,
      performer_name: event.performer_name || null,
      performer_type: event.performer_type || null,
      created_at: event.created_at,
      updated_at: event.updated_at,
      highlights: event.highlights || [],
      keywords: event.keywords || [],
      primary_keywords: event.primary_keywords || [],
      secondary_keywords: event.secondary_keywords || [],
      local_seo_keywords: event.local_seo_keywords || [],
      image_alt_text: event.image_alt_text || null,
      social_copy_whatsapp: event.social_copy_whatsapp || null,
      previous_event_summary: event.previous_event_summary || null,
      attendance_note: event.attendance_note || null,
      cancellation_policy: event.cancellation_policy || null,
      accessibility_notes: event.accessibility_notes || null,
      bookings_enabled: (event.bookings_enabled ?? true) && !closedByWholePubHire.has(event.id),
      booking_cutoff_at: event.booking_cutoff_at ?? null,
      // One answer to "can a guest book this online now?", the same rule the booking route and the
      // database apply, so the website hides the form whenever AMS would refuse (BK-035, BK-089).
      // The fields above stay as they were for the live website until it reads this.
      bookable: !closedByWholePubHire.has(event.id) && onlineBookingClosedReason(event) === null,
      booking_closed_reason: closedByWholePubHire.has(event.id) ? 'booking_closed' : onlineBookingClosedReason(event),
      shortDescription: event.short_description,
      longDescription: event.long_description,
      metaTitle: event.meta_title,
      metaDescription: event.meta_description,
      // The legacy three keep their present values. squareImageUrl is the same
      // value under an honest name; landscape and social are new. Story and
      // print poster URLs are deliberately never emitted.
      // The old `|| event.image_url` fallbacks referenced a column that does not
      // exist on this table, so they always read undefined.
      ...buildEventImageFields(event),
      galleryImages:
        Array.isArray(event.gallery_image_urls) && event.gallery_image_urls.length > 0
          ? event.gallery_image_urls
          : event.hero_image_url
            ? [event.hero_image_url]
            : [],
      imageUrl: event.hero_image_url ?? null, // Single image field for compatibility
      promoVideoUrl: event.promo_video_url,
      highlightVideos: event.highlight_video_urls || [],
      lastEntryTime: event.last_entry_time,
      category: category ? {
        id: category.id,
        name: category.name,
        slug: category.slug,
        color: category.color,
        icon: category.icon
      } : null,
      ...eventToSchema(event, sortedFaqs),
      // Schema.org capacity names. The website reads ONLY these two for its
      // scarcity and sold-out copy, so they have to carry the live snapshot.
      // Placed after the eventToSchema spread so a future change there cannot
      // clobber them. Left undefined (absent from the JSON, as before they were
      // dropped) when the event has no capacity: emitting 0 would make every
      // uncapped event read as sold out on the website.
      // Both gated on the SAME condition: emitting remaining 0 without a maximum
      // makes the website read an uncapped event as sold out.
      ...(typeof capacityRow.capacity === 'number'
        ? {
            maximumAttendeeCapacity: capacityRow.capacity,
            remainingAttendeeCapacity: isFull
              ? 0
              : typeof totalRemaining === 'number'
                ? totalRemaining
                : undefined,
          }
        : {}),
      custom_messages: customMessages,
      _meta: {
        lastUpdated,
      },
    };

    return createApiResponse(extendedEvent);
  }, ['read:events'], _request);
}

export async function OPTIONS(request: NextRequest) {
  return createCorsPreflightResponse({ request, methods: 'GET, OPTIONS' });
}

/** Active ticket types, or null when the flag is off, there are none, or they could not be read. */
async function loadTicketTypes(
  supabase: ReturnType<typeof createAdminClient>,
  eventId: string,
  event: Record<string, any>
): Promise<EventTicketTypeDTO[] | null> {
  if (!eventTicketTypesEnabled()) return null
  try {
    const dtos = await loadEventTicketTypeDTOs(supabase, eventId, event)
    return dtos.length > 0 ? dtos : null
  } catch (ticketTypesError) {
    console.error('[events:id] failed to load ticket types', ticketTypesError)
    return null
  }
}

function resolveMarketingShortLinkRow(rows: EventShortLinkRow[], channel: string): EventShortLinkRow | null {
  return rows
    .filter((row) => {
      if (!row || typeof row.short_code !== 'string' || !row.short_code.trim()) {
        return false;
      }
      if (!row.metadata || typeof row.metadata !== 'object') {
        return false;
      }
      // The event's own link only: a per-ad or per-post variant is never handed out in its place.
      if (isShortLinkVariant(row)) {
        return false;
      }
      return row.metadata.channel === channel;
    })
    .sort((left, right) => {
      const leftTime = left.updated_at ? Date.parse(left.updated_at) : 0;
      const rightTime = right.updated_at ? Date.parse(right.updated_at) : 0;
      return rightTime - leftTime;
    })[0] ?? null;
}

function formatMarketingShortLink(row: EventShortLinkRow | null): string | null {
  if (!row) {
    return null;
  }

  return buildShortLinkUrl(row.short_code);
}

function buildMarketingShortLinkMap(rows: EventShortLinkRow[]): Record<string, string> {
  return buildMarketingLinkMap(rows, (row) => buildShortLinkUrl(row.short_code));
}

function buildMarketingDestinationUrlMap(rows: EventShortLinkRow[]): Record<string, string> {
  return buildMarketingLinkMap(rows, (row) => row.destination_url || '');
}

function buildMarketingLinkMap(
  rows: EventShortLinkRow[],
  formatter: (row: EventShortLinkRow) => string
): Record<string, string> {
  const result: Record<string, string> = {};
  const channels = Array.from(new Set(rows
    .map(row => row.metadata?.channel)
    .filter((channel): channel is string => typeof channel === 'string' && channel.length > 0)));

  for (const channel of channels) {
    const row = resolveMarketingShortLinkRow(rows, channel);
    if (!row) continue;

    const value = formatter(row);
    if (value) {
      result[channel] = value;
    }
  }

  return result;
}
