import { NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { withApiAuth, createApiResponse, createErrorResponse, createCorsPreflightResponse } from '@/lib/api/auth';
import { eventToSchema } from '@/lib/api/schema';
import { EVENT_TODAY_COLUMNS } from '@/lib/api/event-columns';
import { getTodayIsoDate } from '@/lib/dateUtils';

export async function GET(_request: NextRequest) {
  return withApiAuth(async (_req, _apiKey) => {
    const { searchParams } = new URL(_request.url);
    const status = searchParams.get('status');
    const supabase = createAdminClient();
    const today = getTodayIsoDate();

    // The category used to be embedded here too, but nothing in the response read it.
    let query = supabase
      .from('events')
      .select(EVENT_TODAY_COLUMNS)
      .eq('date', today)
      .order('time', { ascending: true });

    // Apply filters. A draft is not public yet, so it is never listed, whatever is asked for.
    if (status && status !== 'all') {
      const statuses = status.split(',').map(s => s.trim()).filter(s => s && s !== 'draft');
      if (statuses.length === 0) {
        return createApiResponse({ events: [], meta: { date: today, total: 0, lastUpdated: new Date().toISOString() } });
      }
      query = query.in('event_status', statuses);
    } else if (status === 'all') {
      query = query.or('event_status.is.null,event_status.neq.draft');
    } else {
      query = query.eq('event_status', 'scheduled');
    }

    const { data: events, error } = await query;

    if (error) {
      return createErrorResponse('Failed to fetch today\'s events', 'DATABASE_ERROR', 500);
    }

    // Transform events to Schema.org format
    const schemaEvents = events?.map(event => {
      return {
        id: event.id,
        slug: event.slug,
        bookingUrl: event.booking_url || null,
        event_status: event.event_status,
        ...eventToSchema(event),
      };
    }) || [];

    return createApiResponse({
      events: schemaEvents,
      meta: {
        date: today,
        total: schemaEvents.length,
        lastUpdated: new Date().toISOString(),
      },
    });
  }, ['read:events'], _request);
}

export async function OPTIONS(request: NextRequest) {
  return createCorsPreflightResponse({ request, methods: 'GET, OPTIONS' });
}
