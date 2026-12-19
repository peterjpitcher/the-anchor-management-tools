// The schedule never shows the wrong day after a quick date change (review 19 December 2026), and
// the next-event line reads on a slow timer rather than every clock tick.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { FOH_UPCOMING_EVENTS_REFRESH_MS, useFohBookings } from './useFohBookings'

type Deferred = { resolve: (value: unknown) => void }

function scheduleFor(date: string) {
  return { date, lanes: [], unassigned_bookings: [], service_window: null }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('useFohBookings', () => {
  it('drops a reload reply for a day no longer on screen', async () => {
    const pending: Record<string, Deferred[]> = {}
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/foh/events/upcoming')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      const date = new URL(url, 'http://localhost').searchParams.get('date') ?? ''
      return new Promise((resolve) => {
        ;(pending[date] ||= []).push({
          resolve: () => resolve({ ok: true, json: async () => ({ success: true, data: scheduleFor(date) }) }),
        })
      })
    }))

    const { result, rerender } = renderHook(({ date }) => useFohBookings({ date }), { initialProps: { date: '2026-12-19' } })
    await waitFor(() => expect(pending['2026-12-19']?.length).toBe(1))
    await act(async () => { pending['2026-12-19'][0].resolve(null) })
    await waitFor(() => expect(result.current.schedule?.date).toBe('2026-12-19'))

    // A reload for the 19th goes out, then the screen moves to the 20th before it answers.
    let reload: Promise<void> | null = null
    act(() => { reload = result.current.reloadSchedule() })
    rerender({ date: '2026-12-20' })
    await waitFor(() => expect(pending['2026-12-20']?.length).toBe(1))
    await act(async () => { pending['2026-12-20'][0].resolve(null) })
    await waitFor(() => expect(result.current.schedule?.date).toBe('2026-12-20'))

    // The old reply lands last and is dropped.
    await act(async () => {
      pending['2026-12-19'][1].resolve(null)
      await reload
    })
    expect(result.current.schedule?.date).toBe('2026-12-20')
  })

  it('reads the next event once, then on a slow timer, not on every clock tick', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/foh/events/upcoming')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: scheduleFor('2026-12-19') }) })
    })
    vi.stubGlobal('fetch', fetchMock)
    const upcomingCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/foh/events/upcoming')).length

    const { rerender } = renderHook(({ clockNow }) => useFohBookings({ date: '2026-12-19', clockNow }), {
      initialProps: { clockNow: new Date('2026-12-19T18:00:00Z') },
    })
    await waitFor(() => expect(upcomingCalls()).toBe(1))

    // The clock ticks every minute on the screen; that alone no longer reloads it.
    rerender({ clockNow: new Date('2026-12-19T18:01:00Z') })
    rerender({ clockNow: new Date('2026-12-19T18:02:00Z') })
    expect(upcomingCalls()).toBe(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(FOH_UPCOMING_EVENTS_REFRESH_MS) })
    expect(upcomingCalls()).toBe(2)
  })
})
