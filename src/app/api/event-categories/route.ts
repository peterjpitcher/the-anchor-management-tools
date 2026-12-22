import { NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { withApiAuth, createApiResponse, createErrorResponse, createCorsPreflightResponse } from '@/lib/api/auth';
import { getTodayIsoDate } from '@/lib/dateUtils';

export async function GET(_request: NextRequest) {
  return withApiAuth(async (_req, _apiKey) => {
    const supabase = createAdminClient();
    
    const { data: categories, error } = await supabase
      .from('event_categories')
      .select('*')
      .or('is_active.eq.true,is_active.is.null')
      .order('sort_order', { ascending: true });

    if (error) {
      return createErrorResponse('Failed to fetch event categories', 'DATABASE_ERROR', 500);
    }

    const today = getTodayIsoDate();
    // A draft is not public yet, so it does not count towards a category's upcoming events.
    const activeStatuses = ['scheduled', 'postponed', 'rescheduled'];

    const { data: eventRows, error: eventError } = await supabase
      .from('events')
      .select('category_id')
      .gte('date', today)
      .in('event_status', activeStatuses);

    if (eventError) {
      return createErrorResponse('Failed to fetch event counts', 'DATABASE_ERROR', 500);
    }

    const eventCounts = (eventRows || []).reduce((acc: Record<string, number>, row: any) => {
      if (row.category_id) {
        acc[row.category_id] = (acc[row.category_id] || 0) + 1;
      }
      return acc;
    }, {});

    const formattedCategories = categories?.map(category => ({
      id: category.id,
      name: category.name,
      description: category.description,
      color: category.color,
      icon: category.icon,
      slug: category.slug,
      imageUrl: category.default_image_url,
      defaultImageUrl: category.default_image_url,
      thumbnailImageUrl: category.thumbnail_image_url,
      posterImageUrl: category.poster_image_url,
      // SEO/Content fields
      shortDescription: category.short_description,
      longDescription: category.long_description,
      highlights: category.highlights || [],
      metaTitle: category.meta_title,
      metaDescription: category.meta_description,
      keywords: category.keywords || [],
      // Video fields
      promoVideoUrl: category.promo_video_url,
      highlightVideoUrls: category.highlight_video_urls || [],
      // Default event settings
      default_start_time: category.default_start_time,
      default_end_time: category.default_end_time,
      default_capacity: category.default_capacity,
      default_reminder_hours: category.default_reminder_hours,
      default_price: category.default_price,
      default_is_free: category.default_is_free,
      default_performer_type: category.default_performer_type,
      default_event_status: category.default_event_status,
      default_duration_minutes: category.default_duration_minutes,
      default_doors_time: category.default_doors_time,
      default_last_entry_time: category.default_last_entry_time,
      default_booking_url: category.default_booking_url,
      default_booking_mode: category.default_booking_mode,
      default_payment_mode: category.default_payment_mode,
      default_performer_name: category.default_performer_name,
      faqs: category.faqs || [],
      sort_order: category.sort_order,
      is_active: category.is_active,
      event_count: eventCounts[category.id] || 0,
    })) || [];

    return createApiResponse({
      categories: formattedCategories,
      meta: {
        total: formattedCategories.length,
        lastUpdated: new Date().toISOString(),
      },
    });
  }, ['read:events'], _request);
}

export async function OPTIONS(request: NextRequest) {
  return createCorsPreflightResponse({ request, methods: 'GET, OPTIONS' });
}
