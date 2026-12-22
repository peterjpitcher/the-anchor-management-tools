import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock admin client
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(),
}))

// Mock qrcode
vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,mock') },
}))

import { createAdminClient } from '@/lib/supabase/admin'
import { EventMarketingLinksPartialError, EventMarketingService } from './event-marketing'
import { EVENT_MARKETING_CHANNELS, isEventMarketingQrChannel, shouldAutoGenerateEventMarketingChannel } from '@/lib/event-marketing-links'

/** Makes a mock query builder awaitable, as the real one is, resolving to `value`. */
const thenResolve = (value: unknown) => (resolve: (result: unknown) => unknown) => resolve(value)

const mockEvent = {
  id: 'evt-123456',
  slug: 'test-event',
  name: 'Test Event',
  date: '2026-04-01',
}

function makeSupabaseMock(overrides: Record<string, unknown> = {}) {
  const chainable = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: mockEvent, error: null }),
    then: thenResolve({ data: [], error: null }),
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    from: vi.fn().mockReturnThis(),
    ...overrides,
  }
  chainable.from = vi.fn().mockReturnValue(chainable)
  return chainable
}

describe('EventMarketingService.generateLinks', () => {
  beforeEach(() => vi.clearAllMocks())

  it('meta_ads channel has correct UTM config', () => {
    const metaAds = EVENT_MARKETING_CHANNELS.find(c => c.key === 'meta_ads')
    expect(metaAds).toBeDefined()
    expect(metaAds!.utmSource).toBe('facebook')
    expect(metaAds!.utmMedium).toBe('paid_social')
    expect(metaAds!.utmContent).toBe('meta_ads_main')
    expect(metaAds!.shortCodePrefix).toBe('ma')
    expect(metaAds!.tier).toBe('always_on')
  })

  it('upserts always-on and QR placement channels, but not optional digital channels', async () => {
    const insertedChannels: string[] = []

    const insertMock = vi.fn().mockImplementation((row: any) => {
      if (row?.metadata?.channel) insertedChannels.push(row.metadata.channel)
      return {
        select: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue({
          data: {
            id: 'sl-x',
            short_code: 'xx123456',
            destination_url: 'https://x',
            metadata: { channel: row?.metadata?.channel, utm: {} },
            updated_at: null,
          },
          error: null,
        }),
      }
    })

    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: mockEvent, error: null }),
      then: thenResolve({ data: [], error: null }),
      insert: insertMock,
      update: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    await EventMarketingService.generateLinks(mockEvent.id)

    const generatedKeys = EVENT_MARKETING_CHANNELS.filter(shouldAutoGenerateEventMarketingChannel).map(c => c.key)
    const optionalDigitalKeys = EVENT_MARKETING_CHANNELS
      .filter(c => c.tier === 'on_demand' && !isEventMarketingQrChannel(c))
      .map(c => c.key)

    expect(insertMock).toHaveBeenCalledTimes(generatedKeys.length)
    generatedKeys.forEach(key => {
      expect(insertedChannels).toContain(key)
    })
    optionalDigitalKeys.forEach(key => {
      expect(insertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ channel: key }) })
      )
    })
  })

  it('never repoints a per-ad variant as if it were the event link', async () => {
    const variant = {
      id: 'sl-variant',
      short_code: 'mv0001',
      destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=facebook&utm_content=ad_one',
      metadata: { event_id: mockEvent.id, channel: 'meta_ads', utm_variant: true, utm_content: 'ad_one' },
      updated_at: null,
    }
    const insertMock = vi.fn().mockImplementation((row: any) => ({
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { id: 'sl-new', short_code: 'xx123456', destination_url: 'https://x', metadata: { channel: row?.metadata?.channel, utm: {} }, updated_at: null },
        error: null,
      }),
    }))
    const updateMock = vi.fn().mockReturnThis()
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: mockEvent, error: null }),
      then: thenResolve({ data: [variant], error: null }),
      insert: insertMock,
      update: updateMock,
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    await EventMarketingService.generateLinks(mockEvent.id)

    expect(updateMock).not.toHaveBeenCalled()
    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ channel: 'meta_ads' }) })
    )
  })
})

describe('EventMarketingService.generateLinks when a channel fails', () => {
  beforeEach(() => vi.clearAllMocks())

  it('writes the other channels and then reports the failed one, so the save can warn', async () => {
    const generatedKeys = EVENT_MARKETING_CHANNELS.filter(shouldAutoGenerateEventMarketingChannel).map(c => c.key)
    const failing = generatedKeys[0]
    const insertMock = vi.fn().mockImplementation((row: any) => ({
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue(
        row?.metadata?.channel === failing
          ? { data: null, error: { code: '42501', message: 'permission denied' } }
          : { data: { id: 'sl-x', short_code: 'xx', destination_url: 'https://x', metadata: { channel: row?.metadata?.channel, utm: {} }, updated_at: null }, error: null },
      ),
    }))
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: mockEvent, error: null }),
      contains: vi.fn().mockResolvedValue({ data: [], error: null }),
      insert: insertMock,
      update: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const error = await EventMarketingService.generateLinks(mockEvent.id).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(EventMarketingLinksPartialError)
    expect((error as EventMarketingLinksPartialError).failedChannels).toEqual([failing])
    expect(insertMock).toHaveBeenCalledTimes(generatedKeys.length)
    consoleError.mockRestore()
  })
})

describe('EventMarketingService.generateSingleLink', () => {
  beforeEach(() => vi.clearAllMocks())

  it("returns the event's own link, never a per-post variant of it", async () => {
    const variant = { id: 'sl-v', short_code: 'fp0001', destination_url: 'https://www.the-anchor.pub/events/test-event?utm_content=cheers_post_1', metadata: { event_id: mockEvent.id, channel: 'facebook', utm_variant: true }, updated_at: null }
    const own = { id: 'sl-1', short_code: 'fb123456', destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=facebook', metadata: { event_id: mockEvent.id, channel: 'facebook', utm: {} }, updated_at: null }
    const insert = vi.fn()
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValueOnce({ data: mockEvent, error: null }),
      then: thenResolve({ data: [variant, own], error: null }),
      insert,
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const result = await EventMarketingService.generateSingleLink(mockEvent.id, 'facebook')

    expect(result.shortCode).toBe('fb123456')
    expect(insert).not.toHaveBeenCalled()
  })

  it("makes the event's own link when only variants exist", async () => {
    const variant = { id: 'sl-v', short_code: 'mv0001', destination_url: 'https://www.the-anchor.pub/events/test-event?utm_content=ad_one', metadata: { event_id: mockEvent.id, channel: 'meta_ads', utm_variant: true }, updated_at: null }
    const insert = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { id: 'sl-2', short_code: 'ma654321', destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=facebook&utm_medium=paid_social', metadata: { event_id: mockEvent.id, channel: 'meta_ads', utm: {} }, updated_at: null },
        error: null,
      }),
    })
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValueOnce({ data: mockEvent, error: null }),
      then: thenResolve({ data: [variant], error: null }),
      insert,
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const result = await EventMarketingService.generateSingleLink(mockEvent.id, 'meta_ads')

    expect(insert).toHaveBeenCalledOnce()
    expect(result.shortCode).toBe('ma654321')
  })

  it('returns a link for a valid on_demand channel', async () => {
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn()
        .mockResolvedValueOnce({ data: mockEvent, error: null })
        .mockResolvedValueOnce({
          data: {
            id: 'sl-1',
            short_code: 'nl123456',
            destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=newsletter',
            metadata: { event_id: mockEvent.id, channel: 'newsletter', utm: {} },
            updated_at: null,
          },
          error: null,
        }),
      then: thenResolve({ data: [], error: null }),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const result = await EventMarketingService.generateSingleLink(mockEvent.id, 'newsletter')

    expect(result.channel).toBe('newsletter')
    expect(result.shortCode).toMatch(/^nl/)
    expect(result.type).toBe('digital')
    expect(result.qrCode).toBeUndefined()
  })

  it('includes qrCode for print channels', async () => {
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn()
        .mockResolvedValueOnce({ data: mockEvent, error: null })
        .mockResolvedValueOnce({
          data: {
            id: 'sl-2',
            short_code: 'po123456',
            destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=poster',
            metadata: { event_id: mockEvent.id, channel: 'poster', utm: {} },
            updated_at: null,
          },
          error: null,
        }),
      then: thenResolve({ data: [], error: null }),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const result = await EventMarketingService.generateSingleLink(mockEvent.id, 'poster')

    expect(result.channel).toBe('poster')
    expect(result.type).toBe('print')
    expect(result.qrCode).toBe('data:image/png;base64,mock')
  })

  it('includes qrCode for screen channels', async () => {
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn()
        .mockResolvedValueOnce({ data: mockEvent, error: null })
        .mockResolvedValueOnce({
          data: {
            id: 'sl-3',
            short_code: 'sc123456',
            destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=in_game_screen',
            metadata: { event_id: mockEvent.id, channel: 'in_game_screen', utm: {} },
            updated_at: null,
          },
          error: null,
        }),
      then: thenResolve({ data: [], error: null }),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const result = await EventMarketingService.generateSingleLink(mockEvent.id, 'in_game_screen')

    expect(result.channel).toBe('in_game_screen')
    expect(result.type).toBe('screen')
    expect(result.qrCode).toBe('data:image/png;base64,mock')
  })

  it('throws if channel key does not exist in config', async () => {
    const supabaseMock = makeSupabaseMock()
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    await expect(
      EventMarketingService.generateSingleLink(mockEvent.id, 'unknown_channel' as any)
    ).rejects.toThrow()
  })

  it('throws if event is not found', async () => {
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValueOnce({ data: null, error: { message: 'not found' } }),
      then: thenResolve({ data: [], error: null }),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    await expect(
      EventMarketingService.generateSingleLink(mockEvent.id, 'newsletter')
    ).rejects.toThrow('Event not found')
  })
})

describe('EventMarketingService.getLinks', () => {
  beforeEach(() => vi.clearAllMocks())

  const own = {
    id: 'sl-own',
    short_code: 'ma123456',
    destination_url: 'https://www.the-anchor.pub/events/test-event?utm_source=facebook',
    metadata: { event_id: mockEvent.id, channel: 'meta_ads', utm: {} },
    updated_at: null,
    click_count: 4,
    last_clicked_at: null,
  }
  const variant = {
    ...own,
    id: 'sl-variant',
    short_code: 'mv0001',
    metadata: { event_id: mockEvent.id, channel: 'meta_ads', utm_variant: true, utm: {} },
  }
  const poster = {
    ...own,
    id: 'sl-poster',
    short_code: 'po123456',
    metadata: { event_id: mockEvent.id, channel: 'poster', utm: {} },
  }

  function mockLinks(rows: unknown[]) {
    const eq = vi.fn().mockReturnThis()
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq,
      then: thenResolve({ data: rows, error: null }),
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)
    return { eq }
  }

  it('leaves out per-ad variants and filters on the indexed event id', async () => {
    const { eq } = mockLinks([own, variant])

    const links = await EventMarketingService.getLinks(mockEvent.id)

    expect(links.map((link) => link.id)).toEqual(['sl-own'])
    expect(eq).toHaveBeenCalledWith('metadata->>event_id', mockEvent.id)
  })

  it('skips QR images when asked', async () => {
    mockLinks([poster])

    const withQr = await EventMarketingService.getLinks(mockEvent.id)
    const withoutQr = await EventMarketingService.getLinks(mockEvent.id, { includeQr: false })

    expect(withQr[0].qrCode).toBe('data:image/png;base64,mock')
    expect(withoutQr[0].qrCode).toBeUndefined()
  })
})

describe('EventMarketingService.generateLinks failure reporting', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reports the channels it could not create', async () => {
    const insert = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } }),
    })
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: mockEvent, error: null }),
      then: thenResolve({ data: [], error: null }),
      insert,
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const error = await EventMarketingService.generateLinks(mockEvent.id).catch((caught: unknown) => caught)

    const expected = EVENT_MARKETING_CHANNELS.filter(shouldAutoGenerateEventMarketingChannel).map((c) => c.key)
    expect(error).toBeInstanceOf(EventMarketingLinksPartialError)
    expect([...(error as EventMarketingLinksPartialError).failedChannels].sort()).toEqual([...expected].sort())
  })

  it('uses the existing link when a concurrent caller made it first', async () => {
    const raced = {
      id: 'sl-raced',
      short_code: 'fb999999',
      destination_url: 'https://www.the-anchor.pub/events/test-event',
      metadata: { event_id: mockEvent.id, channel: 'facebook', utm: {} },
      updated_at: null,
    }
    const insert = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint "short_links_event_channel_canonical_key"' },
      }),
    })
    let shortLinkReads = 0
    const supabaseMock = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValueOnce({ data: mockEvent, error: null }),
      // First read: the existing links (none, so the insert runs). Later reads: the re-select
      // after the unique violation, which finds the link the other caller made.
      then: (resolve: (value: unknown) => unknown) => {
        shortLinkReads++
        return resolve({ data: shortLinkReads === 1 ? [] : [raced], error: null })
      },
      insert,
    }
    vi.mocked(createAdminClient).mockReturnValue(supabaseMock as any)

    const result = await EventMarketingService.generateSingleLink(mockEvent.id, 'facebook')

    expect(result.id).toBe('sl-raced')
    expect(insert).toHaveBeenCalledOnce()
  })
})
