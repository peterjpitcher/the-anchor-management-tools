import { NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { withApiAuth, createApiResponse, createErrorResponse, createCorsPreflightResponse } from '@/lib/api/auth';
import { getTodayIsoDate } from '@/lib/dateUtils';

export async function GET(_request: NextRequest) {
  return withApiAuth(async (_req, _apiKey) => {
    const supabase = createAdminClient();
    
    // A legacy route from before repeating events (those are /api/event-series now). Nothing in
    // this app calls it and the website's use of it is unknown, so it stays, but it no longer reads
    // every event ever held, nor drafts: upcoming public events only, and only the columns mapped.
    const { data: recurringEvents, error } = await supabase
      .from('events')
      .select(`
        id,
        name,
        time,
        performer_name,
        performer_type,
        price,
        is_free,
        category:event_categories(
          id,
          name,
          description,
          color,
          icon
        )
      `)
      .gte('date', getTodayIsoDate())
      .or('event_status.is.null,event_status.neq.draft')
      .order('name', { ascending: true });

    if (error) {
      return createErrorResponse('Failed to fetch recurring events', 'DATABASE_ERROR', 500);
    }

    // Transform events
    const formattedEvents = recurringEvents?.map(event => ({
      id: event.id,
      name: event.name,
      category: event.category,
      default_time: event.time,
      performer: event.performer_name ? {
        name: event.performer_name,
        type: event.performer_type || 'Person',
      } : undefined,
      price: {
        amount: event.price || 0,
        currency: 'GBP',
        is_free: event.is_free !== false,
      },
    })) || [];

    return createApiResponse({
      recurring_events: formattedEvents,
      meta: {
        total: formattedEvents.length,
        lastUpdated: new Date().toISOString(),
      },
    });
  }, ['read:events'], _request);
}

export async function OPTIONS(request: NextRequest) {
  return createCorsPreflightResponse({ request, methods: 'GET, OPTIONS' });
}
