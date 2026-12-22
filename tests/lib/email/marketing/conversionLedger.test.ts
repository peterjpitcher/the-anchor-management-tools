import { describe, expect, it, vi } from 'vitest'

import {
  buildConversionReport,
  bookingKey,
  classifyConversions,
  formatBookingCount,
  formatEnquiryCount,
  type AnalyticsConversionRow,
  type BookingState,
  type MarketingConversionRow,
} from '@/lib/email/marketing/conversion-ledger'
import { fetchCampaignConversionReport, fetchRecipientConversionReport } from '@/lib/email/marketing/attribution'
import { getCampaignStats } from '@/services/marketing-campaigns'
import { FakeDb } from '../../insights/helpers/fake-db'

/**
 * Email 2027 brief, A05: bookings and enquiries are typed, keyed by (object type, id) and never
 * conflated. Synthetic identities only: every id below is invented.
 */

const adminDb = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminDb.current }))

type Row = Record<string, unknown>

const CAMPAIGN = '00000000-0000-4000-8000-0000000000c1'
const OTHER_CAMPAIGN = '00000000-0000-4000-8000-0000000000c2'
const UTM = 'synthetic-december-invite'
const R1 = '00000000-0000-4000-8000-0000000000a1'
const R2 = '00000000-0000-4000-8000-0000000000a2'
const R3 = '00000000-0000-4000-8000-0000000000a3'
const T1 = '00000000-0000-4000-8000-0000000000b1'
const E1 = '00000000-0000-4000-8000-0000000000e1'
const H1 = '00000000-0000-4000-8000-0000000000f1'

function analytics(id: number, row: Partial<AnalyticsConversionRow> & { utmCampaign?: string; utmContent?: string }): Row {
  const metadata = { ...(row.metadata ?? {}), utm_campaign: row.utmCampaign ?? UTM, utm_content: row.utmContent ?? null }
  return {
    id,
    event_type: row.event_type ?? null,
    table_booking_id: row.table_booking_id ?? null,
    event_booking_id: row.event_booking_id ?? null,
    private_booking_id: row.private_booking_id ?? null,
    created_at: row.created_at ?? '2026-12-01T10:00:00.000Z',
    metadata,
    // The fake resolves a PostgREST JSON path as a plain key.
    'metadata->>utm_campaign': metadata.utm_campaign,
    'metadata->>utm_content': metadata.utm_content,
  }
}

function conversion(id: string, row: Partial<MarketingConversionRow> & { recipientId?: string | null; campaignId?: string | null; utmCampaign?: string | null }): Row {
  return {
    id,
    conversion_type: row.conversion_type ?? 'other',
    occurred_at: row.occurred_at ?? '2026-12-01T10:00:01.000Z',
    party_size: row.party_size ?? null,
    metadata: row.metadata ?? {},
    utm_campaign: row.utmCampaign === undefined ? UTM : row.utmCampaign,
    campaign_id: row.campaignId === undefined ? CAMPAIGN : row.campaignId,
    recipient_id: row.recipientId ?? null,
  }
}

/**
 * The brief's A05 pass case: one tagged table booking written to BOTH stores, one event booking
 * and one separate group enquiry, each from a different recipient of the same campaign.
 */
function passCaseTables(): Record<string, Row[]> {
  return {
    marketing_campaigns: [
      {
        id: CAMPAIGN, name: 'Synthetic invite', subject: 'Subject', preheader: null, status: 'completed', kind: 'one_off',
        audience_type: 'customer', audience: { include_tags: [], exclude_tags: [] }, link_map: {}, utm_campaign: UTM,
        scheduled_for: '2026-11-30T09:00:00.000Z', created_at: '2026-11-20T09:00:00.000Z', updated_at: '2026-11-20T09:00:00.000Z',
      },
    ],
    marketing_campaign_recipients: [],
    email_messages: [],
    customers: [],
    business_contacts: [],
    short_links: [],
    short_link_clicks: [],
    analytics_events: [
      analytics(1, { event_type: 'table_booking_created', table_booking_id: T1, utmContent: R1, metadata: { party_size: 6 } }),
      // A deposit row on the same booking carries the same tag and is not a second booking.
      analytics(2, { event_type: 'table_deposit_started', table_booking_id: T1, utmContent: R1, metadata: { deposit_amount: 60 } }),
      analytics(3, { event_type: 'event_booking_created', event_booking_id: E1, utmContent: R2, metadata: { seats: 2 } }),
    ],
    marketing_conversions: [
      conversion('mc-1', { conversion_type: 'table_booking', recipientId: R1, party_size: 6, metadata: { table_booking_id: T1 } }),
      conversion('mc-2', { conversion_type: 'christmas_enquiry', recipientId: R3, party_size: 30 }),
    ],
    table_bookings: [{ id: T1, status: 'confirmed', party_size: 6 }],
    bookings: [{ id: E1, status: 'confirmed', seats: 2 }],
    private_bookings: [],
  }
}

describe('conversion ledger (pure)', () => {
  it('reports-01: types, deduplicates and separates bookings from enquiries', () => {
    // Exactly the synthetic case: T1 in analytics once and in marketing_conversions twice, E1 in
    // analytics, H1 an enquiry, then E1 cancelled in the booking system.
    const classified = classifyConversions(
      [
        { event_type: 'table_booking_created', table_booking_id: 'T1', event_booking_id: null, private_booking_id: null, created_at: '2026-12-01T10:00:00Z', metadata: {} },
        { event_type: 'event_booking_created', table_booking_id: null, event_booking_id: 'E1', private_booking_id: null, created_at: '2026-12-01T11:00:00Z', metadata: {} },
      ],
      [
        { id: 'row-1', conversion_type: 'table_booking', occurred_at: '2026-12-01T10:00:01Z', party_size: 4, metadata: { table_booking_id: 'T1' } },
        { id: 'row-2', conversion_type: 'table_booking', occurred_at: '2026-12-01T10:00:02Z', party_size: 4, metadata: { table_booking_id: 'T1' } },
        { id: 'row-3', conversion_type: 'private_booking_enquiry', occurred_at: '2026-12-01T12:00:00Z', party_size: 20, metadata: { private_booking_id: 'H1' } },
      ],
    )

    const states = new Map<string, BookingState>([
      [bookingKey('table_booking', 'T1'), { status: 'confirmed', covers: 4 }],
      [bookingKey('event_booking', 'E1'), { status: 'cancelled', covers: 2 }],
    ])
    const report = buildConversionReport(classified, { states })

    expect(report).toMatchObject({
      bookings: 2, // original bookings
      activeBookings: 1,
      enquiries: 1,
      attendedCovers: null, // actual attendance is not measured here, and is never invented
      bookedCovers: 4,
      unclassified: 0,
      unavailable: [],
    })
    // Both original booking facts stay visible after the cancellation.
    expect([...classified.bookings.keys()].sort()).toEqual([bookingKey('event_booking', 'E1'), bookingKey('table_booking', 'T1')])
  })

  it('reports-02: an unreadable enquiry store is unavailable, not zero', () => {
    const report = buildConversionReport(classifyConversions([], []), { states: new Map(), enquiriesUnavailable: true })
    expect(report.enquiries).toBeNull()
    expect(report.value).toBeNull()
    expect(report.unavailable).toEqual(['marketing_conversions'])
  })

  it('an unreadable booking state leaves the active count unknown rather than zero', () => {
    const classified = classifyConversions(
      [{ event_type: 'table_booking_created', table_booking_id: 'T9', event_booking_id: null, private_booking_id: null, created_at: null, metadata: {} }],
      [],
    )
    const report = buildConversionReport(classified, { states: null })
    expect(report).toMatchObject({ bookings: 1, activeBookings: null, bookedCovers: null, unavailable: ['booking_states'] })
  })

  it('never counts a table booking as an enquiry, nor an untyped row as either', () => {
    const classified = classifyConversions(
      [
        // A booking event with no booking id cannot be credited.
        { event_type: 'table_booking_created', table_booking_id: null, event_booking_id: null, private_booking_id: null, created_at: null, metadata: {} },
        // Payment and deposit rows are not conversions and are not gaps either.
        { event_type: 'payment_succeeded', table_booking_id: 'T2', event_booking_id: null, private_booking_id: null, created_at: null, metadata: { amount: 50 } },
      ],
      [
        { id: 'row-a', conversion_type: 'table_booking', occurred_at: null, party_size: 2, metadata: { table_booking_id: 'T2' } },
        { id: 'row-b', conversion_type: 'table_booking', occurred_at: null, party_size: 2, metadata: {} },
        { id: 'row-c', conversion_type: 'other', occurred_at: null, party_size: null, metadata: {} },
      ],
    )
    expect(classified.bookings.size).toBe(1)
    expect(classified.enquiries.size).toBe(0)
    expect(classified.unclassified).toBe(3)
  })

  it('keys a private-hire enquiry seen in both stores once', () => {
    const classified = classifyConversions(
      [{ event_type: 'private_booking_enquiry_created', table_booking_id: null, event_booking_id: null, private_booking_id: 'P1', created_at: null, metadata: {} }],
      [{ id: 'row-p', conversion_type: 'private_booking_enquiry', occurred_at: null, party_size: 40, metadata: { private_booking_id: 'P1' } }],
    )
    expect(classified.enquiries.size).toBe(1)
    expect(classified.bookings.size).toBe(0)
  })

  it('treats a table reserved with an event booking as that event booking', () => {
    const classified = classifyConversions(
      [
        { event_type: 'event_booking_created', table_booking_id: null, event_booking_id: 'E5', private_booking_id: null, created_at: null, metadata: {} },
        { event_type: 'table_booking_created', table_booking_id: 'T5', event_booking_id: null, private_booking_id: null, created_at: null, metadata: { linked_event_booking_id: 'E5' } },
      ],
      [],
    )
    expect([...classified.bookings.keys()]).toEqual([bookingKey('event_booking', 'E5')])
  })

  it('does not treat a deposit as booking value', () => {
    const classified = classifyConversions(
      [{ event_type: 'table_booking_created', table_booking_id: 'T3', event_booking_id: null, private_booking_id: null, created_at: null, metadata: { deposit_amount: 40 } }],
      [],
    )
    const report = buildConversionReport(classified, { states: new Map([[bookingKey('table_booking', 'T3'), { status: 'confirmed', covers: 4 }]]) })
    expect(report.value).toBeNull()
  })

  it('formats counts for the pages', () => {
    expect(formatBookingCount({ bookings: 2, activeBookings: 2 })).toBe('2')
    expect(formatBookingCount({ bookings: 2, activeBookings: 1 })).toBe('2, 1 active')
    expect(formatBookingCount({ bookings: 2, activeBookings: null })).toBe('2, active unknown')
    expect(formatEnquiryCount(null)).toBe('Unavailable')
    expect(formatEnquiryCount(0)).toBe('0')
  })
})

describe('A05 pass case through the real readers', () => {
  it('counts exactly two bookings and one enquiry at campaign level', async () => {
    const db = new FakeDb(passCaseTables())
    adminDb.current = db.asDb()

    const stats = await getCampaignStats(CAMPAIGN)

    expect(stats.engagement.conversions).toEqual({
      bookings: 2,
      activeBookings: 2,
      bookedCovers: 8,
      enquiries: 1,
      unclassified: 0,
      unavailable: [],
    })
    expect(stats.engagement.conversionValue).toBeNull()
  })

  it('counts exactly two bookings and one enquiry at recipient level', async () => {
    const db = new FakeDb(passCaseTables())
    const report = await fetchRecipientConversionReport(db.asDb() as never, [R1, R2, R3])
    expect(report).toMatchObject({ bookings: 2, activeBookings: 2, enquiries: 1, bookedCovers: 8 })

    // Per recipient: the table booker has one booking and no enquiry.
    const tableBooker = await fetchRecipientConversionReport(db.asDb() as never, [R1])
    expect(tableBooker).toMatchObject({ bookings: 1, enquiries: 0, bookedCovers: 6 })
    const enquirer = await fetchRecipientConversionReport(db.asDb() as never, [R3])
    expect(enquirer).toMatchObject({ bookings: 0, enquiries: 1 })
  })

  it('a repeat write of the same booking changes nothing', async () => {
    const tables = passCaseTables()
    tables.analytics_events.push(analytics(4, { event_type: 'table_booking_created', table_booking_id: T1, utmContent: R1 }))
    tables.marketing_conversions.push(conversion('mc-3', { conversion_type: 'table_booking', recipientId: R1, metadata: { table_booking_id: T1 } }))
    const db = new FakeDb(tables)

    const campaign = await fetchCampaignConversionReport(db.asDb() as never, { id: CAMPAIGN, utmCampaign: UTM })
    const recipients = await fetchRecipientConversionReport(db.asDb() as never, [R1, R2, R3])
    expect(campaign).toMatchObject({ bookings: 2, activeBookings: 2, enquiries: 1 })
    expect(recipients).toMatchObject({ bookings: 2, activeBookings: 2, enquiries: 1 })
  })

  it('cancelling one booking leaves one active, and both originals still counted', async () => {
    const tables = passCaseTables()
    tables.bookings = [{ id: E1, status: 'cancelled', seats: 2 }]
    const db = new FakeDb(tables)

    const campaign = await fetchCampaignConversionReport(db.asDb() as never, { id: CAMPAIGN, utmCampaign: UTM })
    expect(campaign).toMatchObject({ bookings: 2, activeBookings: 1, bookedCovers: 6, enquiries: 1 })
  })

  it('finds a conversion by campaign id when its UTM label differs, without counting it twice', async () => {
    const tables = passCaseTables()
    tables.marketing_conversions.push(conversion('mc-4', { conversion_type: 'contact_form', utmCampaign: 'renamed-label', recipientId: R2 }))
    tables.marketing_conversions.push(conversion('mc-5', { conversion_type: 'contact_form', utmCampaign: 'renamed-label', campaignId: OTHER_CAMPAIGN }))
    const db = new FakeDb(tables)

    const campaign = await fetchCampaignConversionReport(db.asDb() as never, { id: CAMPAIGN, utmCampaign: UTM })
    expect(campaign.enquiries).toBe(2)
  })

  it('reports-02: a missing enquiry table shows as unavailable, bookings still count', async () => {
    const db = new FakeDb(passCaseTables()).fail('marketing_conversions', 'relation does not exist', '42P01')
    adminDb.current = db.asDb()

    const stats = await getCampaignStats(CAMPAIGN)
    expect(stats.engagement.conversions).toMatchObject({ bookings: 2, enquiries: null, unavailable: ['marketing_conversions'] })
  })

  it('any other enquiry read failure is a real error', async () => {
    const db = new FakeDb(passCaseTables()).fail('marketing_conversions', 'timeout')
    await expect(fetchCampaignConversionReport(db.asDb() as never, { id: CAMPAIGN, utmCampaign: UTM })).rejects.toThrow('timeout')
  })

  it('a failed booking state read leaves the active count unknown', async () => {
    const db = new FakeDb(passCaseTables()).fail('bookings', 'timeout')
    const campaign = await fetchCampaignConversionReport(db.asDb() as never, { id: CAMPAIGN, utmCampaign: UTM })
    expect(campaign).toMatchObject({ bookings: 2, activeBookings: null, unavailable: ['booking_states'] })
  })
})
