import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { loadSeriesWhatsAppGroupLinksByCategory, mapEventSeriesRow, type EventSeriesRow } from '@/lib/events/series-data'

type Result = { data: unknown; error: { message: string } | null }

/** A stand-in for the Supabase query chain that resolves to one result. */
function fakeDb(result: Result) {
  const chain: Record<string, unknown> = {}
  for (const method of ['from', 'select', 'eq', 'not', 'order']) {
    chain[method] = vi.fn(() => chain)
  }
  chain.then = (resolve: (value: Result) => unknown) => Promise.resolve(result).then(resolve)
  return chain as never
}

describe('loadSeriesWhatsAppGroupLinksByCategory', () => {
  it('should map each category to its repeating night link, first by name winning', async () => {
    const links = await loadSeriesWhatsAppGroupLinksByCategory(
      fakeDb({
        data: [
          { category_id: 'darts', whatsapp_group_url: 'https://l.the-anchor.pub/7mfwfh' },
          { category_id: 'darts', whatsapp_group_url: 'https://l.the-anchor.pub/second' },
          { category_id: 'quiz', whatsapp_group_url: 'https://l.the-anchor.pub/quiz' },
        ],
        error: null,
      })
    )
    expect(links.get('darts')).toBe('https://l.the-anchor.pub/7mfwfh')
    expect(links.get('quiz')).toBe('https://l.the-anchor.pub/quiz')
    expect(links.size).toBe(2)
  })

  it('should throw when the read fails, so the caller decides what to show', async () => {
    await expect(
      loadSeriesWhatsAppGroupLinksByCategory(fakeDb({ data: null, error: { message: 'boom' } }))
    ).rejects.toThrow('event_series WhatsApp link read failed: boom')
  })
})

describe('mapEventSeriesRow whatsappGroupUrl', () => {
  it('should carry the link into details, and null when the column is empty', () => {
    const row = {
      id: 's1', name: 'Ladies Darts Night', slug: 'ladies-darts-night', category_id: 'darts', weekday: 4,
      start_time: '19:00:00', end_time: '22:00:00', starts_on: '2026-12-03', ends_on: null,
      short_description: 'Darts', page_path: '/ladies-darts-night', is_free: true, audience_note: null,
      skip_when_closed: true, status: 'active', google_calendar_event_id: null,
      created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-26T00:00:00Z',
      brief: null, performer_name: null, performer_type: null, price: null, meta_title: null,
      meta_description: null, long_description: null, highlights: [], primary_keywords: [],
      secondary_keywords: [], local_seo_keywords: [], image_alt_text: null, accessibility_notes: null,
      facebook_event_name: null, facebook_event_description: null, gbp_event_title: null,
      gbp_event_description: null, social_copy_whatsapp: null,
      whatsapp_group_url: 'https://l.the-anchor.pub/7mfwfh',
      square_image_url: null, landscape_image_url: null, social_image_url: null, story_image_url: null,
      print_poster_url: null,
    } satisfies EventSeriesRow
    expect(mapEventSeriesRow(row).details.whatsappGroupUrl).toBe('https://l.the-anchor.pub/7mfwfh')
    expect(mapEventSeriesRow({ ...row, whatsapp_group_url: null }).details.whatsappGroupUrl).toBeNull()
  })
})
