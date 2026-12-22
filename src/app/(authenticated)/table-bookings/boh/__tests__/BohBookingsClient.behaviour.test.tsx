// The BOH board's own behaviour from the 19 December 2026 review: it paints from the server's
// first range without fetching it again, says when a range is cut off, links Manage, names its
// covers figure for what it counts, and only follows "today" when it was opened on today.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { BohBookingsClient } from '../BohBookingsClient'
import type { BohListData } from '@/lib/table-bookings/boh-list'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/table-bookings/boh',
}))

const toastInfo = vi.fn()
vi.mock('@/ds/primitives/Toast', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: (...args: unknown[]) => toastInfo(...args) },
}))

const PAST_DAY = '2026-01-14'

function booking(id: string, guestName: string) {
  return {
    id,
    booking_reference: `TB-${id}`,
    booking_date: PAST_DAY,
    booking_time: '18:00:00',
    party_size: 2,
    committed_party_size: null,
    booking_type: 'regular',
    booking_purpose: 'food',
    status: 'confirmed',
    visual_status: 'confirmed',
    special_requirements: null,
    allergies: [],
    guest_allergies: false,
    dietary_requirements: [],
    seated_at: null,
    left_at: null,
    no_show_at: null,
    cancelled_at: null,
    cancelled_by: null,
    hold_expires_at: null,
    payment_status: null,
    payment_method: null,
    deposit_amount: null,
    deposit_amount_locked: null,
    deposit_waived: false,
    deposit_review_needed: false,
    high_chair_count: 0,
    is_outside_seating: false,
    created_at: null,
    updated_at: null,
    customer: null,
    guest_name: guestName,
    event_id: null,
    event_name: null,
    assigned_tables: [],
    table_names: [],
    assignment_count: 0,
    start_datetime: null,
    end_datetime: null,
  }
}

function listData(overrides: Partial<BohListData> = {}): BohListData {
  const bookings = [booking('1', 'Zara Young')]
  return {
    view: 'day',
    focus_date: PAST_DAY,
    range_start_date: PAST_DAY,
    range_end_date: PAST_DAY,
    total: bookings.length,
    truncated: false,
    tables: [],
    bookings,
    ...overrides,
  }
}

function installFetch() {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/boh/table-bookings?')) {
      const date = new URLSearchParams(url.split('?')[1]).get('date') ?? PAST_DAY
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: listData({ focus_date: date, range_start_date: date, range_end_date: date }) }),
      })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: null }) })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function listFetches(fetchMock: ReturnType<typeof installFetch>) {
  return fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/boh/table-bookings?'))
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('BohBookingsClient behaviour', () => {
  it('paints the server range without fetching it again', async () => {
    const fetchMock = installFetch()
    render(
      <BohBookingsClient
        canEdit
        canManage
        initialDate={PAST_DAY}
        initialView="day"
        initialData={{ list: listData(), summary: null }}
      />
    )

    expect((await screen.findAllByText('Zara Young')).length).toBeGreaterThan(0)
    expect(listFetches(fetchMock)).toHaveLength(0)
  })

  it('links Manage to the booking page and names its covers figure for what it counts', async () => {
    installFetch()
    render(
      <BohBookingsClient canEdit canManage initialView="day" initialDate={PAST_DAY} initialData={{ list: listData(), summary: null }} />
    )

    const manageLinks = await screen.findAllByRole('link', { name: 'Manage booking for Zara Young' })
    expect(manageLinks.length).toBeGreaterThan(0)
    manageLinks.forEach((link) => expect(link).toHaveAttribute('href', '/table-bookings/1'))
    expect(screen.getByText('Table covers')).toBeInTheDocument()
    expect(screen.queryByText('Total covers')).not.toBeInTheDocument()
  })

  it('says when a range has more bookings than the list shows', async () => {
    installFetch()
    render(
      <BohBookingsClient
        canEdit
        canManage
        initialView="day"
        initialDate={PAST_DAY}
        initialData={{ list: listData({ truncated: true }), summary: null }}
      />
    )

    expect(await screen.findByText('Not every booking is listed')).toBeInTheDocument()
  })

  it('stays on a ?date= day when left idle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = installFetch()
    render(
      <BohBookingsClient canEdit canManage initialView="day" initialDate={PAST_DAY} initialData={{ list: listData(), summary: null }} />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
    })

    expect(toastInfo).not.toHaveBeenCalled()
    expect(listFetches(fetchMock)).toHaveLength(0)
  })

  it('moves on to today when it was opened on today and the day has changed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = installFetch()
    // Opened without a ?date= link, on a day that is no longer today (a screen left open overnight).
    render(
      <BohBookingsClient canEdit canManage initialView="day" initialData={{ list: listData(), summary: null }} />
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
    })

    expect(toastInfo).toHaveBeenCalledWith('Moved on to today')
    expect(listFetches(fetchMock).length).toBeGreaterThan(0)
  })
})
