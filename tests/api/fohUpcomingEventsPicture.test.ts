// @vitest-environment node
//
// The FOH upcoming events route sends each event's square picture, so the till's Events tab can
// show it. The real route runs here; only the database is an in-memory fake. Instants are written
// in UTC so the file reads the same in both test zones.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createFakeSupabase } from '../helpers/fakeSupabase'

vi.mock('@/lib/foh/api-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/foh/api-auth')>()
  return { ...actual, requireFohPermission: vi.fn() }
})

import { requireFohPermission } from '@/lib/foh/api-auth'
import { GET as getUpcoming } from '@/app/api/foh/events/upcoming/route'

function seed(events: Record<string, unknown>[]) {
  const db = createFakeSupabase({ events })
  vi.mocked(requireFohPermission).mockResolvedValue({ ok: true, userId: 'user-1', supabase: db } as never)
}

const event = (id: string, name: string, picture: string | null) => ({
  id,
  name,
  date: '2027-02-18',
  time: '19:30',
  start_datetime: '2027-02-18T19:30:00.000Z',
  event_status: 'scheduled',
  thumbnail_image_url: picture,
})

describe('GET /api/foh/events/upcoming', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-02-01T12:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('should send each event picture, and null when an event has none', async () => {
    seed([
      event('event-1', 'Fixture Quiz Night', 'https://made-up-store.example.invalid/event-images/quiz.png'),
      event('event-2', 'Fixture Tasting Evening', null),
    ])

    const response = await getUpcoming(new NextRequest('http://localhost/api/foh/events/upcoming?limit=12'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data.map((row: { name: string; thumbnail_image_url: string | null }) => [row.name, row.thumbnail_image_url])).toEqual([
      ['Fixture Quiz Night', 'https://made-up-store.example.invalid/event-images/quiz.png'],
      ['Fixture Tasting Evening', null],
    ])
  })
})
