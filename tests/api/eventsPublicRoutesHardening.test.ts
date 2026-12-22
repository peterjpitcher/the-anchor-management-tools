import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * The public events routes the website reads with its API key: drafts stay hidden, a malformed
 * filter is a 400 rather than a database 500, each route reads only the columns it maps (and
 * answers exactly as it did with select('*')), and preflights say which methods exist.
 */

vi.mock('@/lib/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/auth')>()
  return {
    ...actual,
    withApiAuth: vi.fn(
      async (handler: (req: Request, key: unknown) => Promise<Response>, _permissions: string[], req?: Request) =>
        handler(req ?? new Request('http://localhost/api/events'), {}),
    ),
  }
})
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/events/slug-redirect', () => ({ resolveMovedEventSlug: vi.fn(async () => null) }))

import { createAdminClient } from '@/lib/supabase/admin'
import { GET as listEvents, OPTIONS as listOptions } from '@/app/api/events/route'
import { GET as eventDetail, OPTIONS as detailOptions } from '@/app/api/events/[id]/route'
import { GET as todayEvents, OPTIONS as todayOptions } from '@/app/api/events/today/route'
import { GET as categoriesGet, OPTIONS as categoriesOptions } from '@/app/api/event-categories/route'
import { OPTIONS as recurringOptions } from '@/app/api/events/recurring/route'
import { OPTIONS as seriesOptions } from '@/app/api/event-series/route'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { FakeDb } from '../lib/insights/helpers/fake-db'

type Row = Record<string, unknown>

const CATEGORY_ID = '0b6c1f8e-1d2a-4c3b-9e4f-5a6b7c8d9e01'
const EVENT_ID = '1c7d2e9f-2e3b-4d4c-8f5a-6b7c8d9e0f12'
const DRAFT_ID = '2d8e3fa0-3f4c-4e5d-9a6b-7c8d9e0f1a23'

/** Every column of `events` with a non-empty value, so a column left off a select shows up. */
function fullEventRow(overrides: Row = {}): Row {
  return {
    id: EVENT_ID,
    slug: 'quiz-night',
    name: 'Quiz night',
    brief: 'A brief',
    event_type: 'quiz',
    date: '2099-09-25',
    time: '19:00',
    end_time: '22:00',
    doors_time: '18:30',
    duration_minutes: 180,
    last_entry_time: '20:00',
    start_datetime: '2099-09-25T18:00:00.000Z',
    event_status: 'scheduled',
    booking_url: 'https://www.the-anchor.pub/events/quiz-night',
    booking_mode: 'communal',
    booking_open: true,
    bookings_enabled: true,
    booking_cutoff_at: '2099-09-25T17:00:00.000Z',
    booking_questions: [{ id: 'q1', label: 'Team name', required: true }],
    collect_guest_details: true,
    category_id: CATEGORY_ID,
    capacity: 999,
    seated_capacity: 999,
    standing_capacity: 999,
    is_free: false,
    payment_mode: 'prepaid',
    price: 12,
    price_per_seat: 10,
    online_discount_type: 'fixed',
    online_discount_value: 2,
    online_discount_ends_at: '2099-09-20T00:00:00.000Z',
    performer_name: 'Quizmaster Q',
    performer_type: 'Person',
    short_description: 'Short',
    long_description: 'Long',
    meta_title: 'Meta title',
    meta_description: 'Meta description',
    keywords: ['quiz'],
    primary_keywords: ['pub quiz'],
    secondary_keywords: ['trivia'],
    local_seo_keywords: ['stanwell'],
    highlights: ['Prizes'],
    image_alt_text: 'Alt',
    hero_image_url: 'https://img.test/hero.jpg',
    thumbnail_image_url: 'https://img.test/thumb.jpg',
    poster_image_url: 'https://img.test/poster.jpg',
    landscape_image_url: 'https://img.test/landscape.jpg',
    social_image_url: 'https://img.test/social.jpg',
    story_image_url: 'https://img.test/story.jpg',
    print_poster_url: 'https://img.test/print.pdf',
    gallery_image_urls: ['https://img.test/g1.jpg'],
    promo_video_url: 'https://video.test/promo.mp4',
    highlight_video_urls: ['https://video.test/h1.mp4'],
    social_copy_whatsapp: 'WhatsApp copy',
    previous_event_summary: 'Last time',
    attendance_note: 'Note',
    cancellation_policy: 'Policy',
    accessibility_notes: 'Step-free',
    created_at: '2099-01-01T00:00:00.000Z',
    facebook_event_name: 'fb',
    facebook_event_description: 'fb desc',
    gbp_event_title: 'gbp',
    gbp_event_description: 'gbp desc',
    opentable_experience_title: 'ot',
    opentable_experience_description: 'ot desc',
    food_served: true,
    kitchen_covers: 10,
    kitchen_food_time: '19:30',
    promo_sms_enabled: true,
    table_talker_url: 'https://img.test/tt.pdf',
    category: { id: CATEGORY_ID, name: 'Quiz', description: 'Quizzes', color: '#000', icon: 'q', slug: 'quiz' },
    event_faqs: [{ id: 'faq-1', question: 'Q?', answer: 'A.', sort_order: 1 }],
    ...overrides,
  }
}

/** The top-level columns of a PostgREST select string, embeds left out. */
function selectedColumns(select: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const char of select) {
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (char === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current.trim())
  return parts.filter((part) => part && !part.includes('('))
}

function project(row: Row, columns: string[]): Row {
  const kept: Row = {}
  for (const key of [...columns, 'category', 'event_faqs']) {
    if (key in row) kept[key] = row[key]
  }
  return kept
}

function buildDb(events: Row[]) {
  const db = new FakeDb({
    events,
    event_categories: [{ id: CATEGORY_ID, name: 'Quiz', description: 'Quizzes', color: '#000', icon: 'q', slug: 'quiz', is_active: null, sort_order: 1 }],
    event_faqs: [{ id: 'faq-1', event_id: EVENT_ID, question: 'Q?', answer: 'A.', sort_order: 1 }],
    event_message_templates: [],
    short_links: [],
    event_series: [],
    event_ticket_types: [],
  })
  db.rpcHandlers.get_event_capacity_snapshot_v05 = (args) =>
    ((args.p_event_ids as string[]) ?? []).map((eventId) => ({
      event_id: eventId, capacity: 49, communal_seated_capacity: 39, standing_capacity: 10,
      seats_remaining: 7, seated_remaining: 7, standing_remaining: 10, total_remaining: 17, is_full: false,
    }))
  db.rpcHandlers.events_closed_by_whole_pub_hire = () => []

  // Record what each events read asked for.
  const selects: string[] = []
  const originalFrom = db.from
  db.from = (table: string) => {
    const query = originalFrom(table)
    if (table === 'events') {
      const originalSelect = query.select.bind(query)
      query.select = ((columns?: string, options?: { count?: string; head?: boolean }) => {
        selects.push(columns ?? '*')
        return originalSelect(columns, options)
      }) as typeof query.select
    }
    return query
  }
  vi.mocked(createAdminClient).mockReturnValue(db.asDb() as unknown as ReturnType<typeof createAdminClient>)
  return { db, selects }
}

async function bodyWithoutTimestamps(response: Response): Promise<unknown> {
  const body = await response.json()
  if (body?.data?.meta) delete body.data.meta.lastUpdated
  return body
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('drafts stay hidden', () => {
  it('lists no draft when no status is asked for', async () => {
    buildDb([fullEventRow(), fullEventRow({ id: DRAFT_ID, slug: 'draft-night', event_status: 'draft' })])
    const response = await listEvents(new NextRequest('https://management.orangejelly.co.uk/api/events'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data.events.map((event: Row) => event.id)).toEqual([EVENT_ID])
    expect(body.data.meta.total).toBe(1)
  })

  it('still lists an event with no status at all', async () => {
    buildDb([fullEventRow({ event_status: null })])
    const response = await listEvents(new NextRequest('https://management.orangejelly.co.uk/api/events'))
    expect((await response.json()).data.events).toHaveLength(1)
  })

  it('keeps status=all as it was', async () => {
    buildDb([fullEventRow(), fullEventRow({ id: DRAFT_ID, slug: 'draft-night', event_status: 'draft' })])
    const response = await listEvents(new NextRequest('https://management.orangejelly.co.uk/api/events?status=all'))
    expect((await response.json()).data.events).toHaveLength(2)
  })

  it.each([
    ['by id', DRAFT_ID],
    ['by slug', 'draft-night'],
  ])('answers 404 for a draft %s', async (_label, id) => {
    buildDb([fullEventRow({ id: DRAFT_ID, slug: 'draft-night', event_status: 'draft' })])
    const response = await eventDetail(
      new NextRequest(`https://management.orangejelly.co.uk/api/events/${id}`),
      { params: Promise.resolve({ id }) },
    )
    expect(response.status).toBe(404)
    expect((await response.json()).error).toEqual({ code: 'NOT_FOUND', message: 'Event not found' })
  })

  it.each(['draft', 'all', 'scheduled,draft'])('never lists a draft from /today, even with status=%s', async (status) => {
    const today = getTodayIsoDate()
    buildDb([
      fullEventRow({ date: today }),
      fullEventRow({ id: DRAFT_ID, slug: 'draft-night', date: today, event_status: 'draft' }),
    ])
    const response = await todayEvents(new NextRequest(`https://management.orangejelly.co.uk/api/events/today?status=${status}`))
    expect(response.status).toBe(200)
    const ids = (await response.json()).data.events.map((event: Row) => event.id)
    expect(ids).not.toContain(DRAFT_ID)
    expect(ids).toEqual(status === 'draft' ? [] : [EVENT_ID])
  })

  it('does not count a draft towards a category', async () => {
    buildDb([
      fullEventRow({ date: getTodayIsoDate() }),
      fullEventRow({ id: DRAFT_ID, slug: 'draft-night', date: getTodayIsoDate(), event_status: 'draft' }),
    ])
    const response = await categoriesGet(new NextRequest('https://management.orangejelly.co.uk/api/event-categories'))
    const body = await response.json()
    expect(body.data.categories[0]).toMatchObject({ id: CATEGORY_ID, event_count: 1 })
  })
})

describe('events list filters', () => {
  it.each([
    ['from_date=tomorrow', 'from_date'],
    ['to_date=2026-02-30', 'to_date'],
    ['category_id=not-a-uuid', 'category_id'],
  ])('answers 400 for %s instead of a database error', async (query, field) => {
    const { db } = buildDb([fullEventRow()])
    const response = await listEvents(new NextRequest(`https://management.orangejelly.co.uk/api/events?${query}`))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } })
    expect(body.error.message).toContain(field)
    expect(db.calls).toEqual([])
  })

  it('accepts a plain date, a date with a time, and a category uuid', async () => {
    buildDb([fullEventRow()])
    const response = await listEvents(new NextRequest(
      `https://management.orangejelly.co.uk/api/events?from_date=2099-09-01&to_date=2099-09-30T23:59:59Z&category_id=${CATEGORY_ID}`,
    ))
    expect(response.status).toBe(200)
    expect((await response.json()).data.events).toHaveLength(1)
  })
})

describe('each route reads only the columns it maps', () => {
  async function compare(run: () => Promise<Response>, row: Row) {
    const full = buildDb([row])
    const fullBody = await bodyWithoutTimestamps(await run())
    expect(full.selects).toHaveLength(1)
    expect(full.selects[0]).not.toMatch(/(^|[\s,])\*([\s,]|$)/)

    buildDb([project(row, selectedColumns(full.selects[0]))])
    const projectedBody = await bodyWithoutTimestamps(await run())

    expect(projectedBody).toEqual(fullBody)
    expect((fullBody as { success: boolean }).success).toBe(true)
  }

  it('GET /api/events', async () => {
    await compare(() => listEvents(new NextRequest('https://management.orangejelly.co.uk/api/events')), fullEventRow())
  })

  it('GET /api/events/{id}', async () => {
    await compare(
      () => eventDetail(new NextRequest(`https://management.orangejelly.co.uk/api/events/${EVENT_ID}`), { params: Promise.resolve({ id: EVENT_ID }) }),
      fullEventRow(),
    )
  })

  it('GET /api/events/today', async () => {
    await compare(
      () => todayEvents(new NextRequest('https://management.orangejelly.co.uk/api/events/today')),
      fullEventRow({ date: getTodayIsoDate() }),
    )
  })
})

describe('preflights', () => {
  it.each([
    ['/api/events', () => listOptions(new NextRequest('https://management.orangejelly.co.uk/api/events', { method: 'OPTIONS' }))],
    ['/api/events/{id}', () => detailOptions(new NextRequest('https://management.orangejelly.co.uk/api/events/x', { method: 'OPTIONS' }))],
    ['/api/events/today', () => todayOptions(new NextRequest('https://management.orangejelly.co.uk/api/events/today', { method: 'OPTIONS' }))],
    ['/api/events/recurring', () => recurringOptions(new NextRequest('https://management.orangejelly.co.uk/api/events/recurring', { method: 'OPTIONS' }))],
    ['/api/event-categories', () => categoriesOptions(new NextRequest('https://management.orangejelly.co.uk/api/event-categories', { method: 'OPTIONS' }))],
    ['/api/event-series', () => seriesOptions(new NextRequest('https://management.orangejelly.co.uk/api/event-series', { method: 'OPTIONS' }))],
  ])('%s offers GET and OPTIONS only', async (_path, call) => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS')
    expect(response.headers.get('access-control-max-age')).toBe('86400')
  })
})
