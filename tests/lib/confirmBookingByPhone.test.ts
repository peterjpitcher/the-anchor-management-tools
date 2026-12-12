import { describe, expect, it, vi } from 'vitest'
import {
  CONFIRMED_BY_PHONE_OPERATION,
  confirmBookingByPhone,
} from '@/lib/table-bookings/awaiting-confirmation'

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }))

const NOW = new Date('2026-12-12T12:00:00Z')

type BookingRow = {
  id: string
  status: string
  guest_confirmed_at: string | null
  booking_date: string
  booking_time: string | null
  start_datetime: string | null
}

const futureBooking: BookingRow = {
  id: 'b1',
  status: 'confirmed',
  guest_confirmed_at: null,
  booking_date: '2026-12-12',
  booking_time: '19:00:00',
  start_datetime: '2026-12-12T19:00:00Z',
}

/** A fake client: one read of the booking, one conditional update, one audit insert. */
function fakeClient(options: {
  booking: BookingRow | null
  readError?: string
  updateRows?: Array<{ id: string }>
  updateError?: string
  auditError?: string
  rereadBooking?: BookingRow | null
}) {
  const update = vi.fn()
  const updateFilters: Array<[string, unknown[]]> = []
  const insert = vi.fn().mockResolvedValue({ error: options.auditError ? { message: options.auditError } : null })
  let reads = 0
  const client = {
    from: vi.fn((table: string) => {
      if (table === 'audit_logs') return { insert }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              reads += 1
              if (options.readError) return { data: null, error: { message: options.readError } }
              const row = reads === 1 ? options.booking : (options.rereadBooking ?? options.booking)
              return { data: row, error: null }
            },
          }),
        }),
        update: (payload: unknown) => {
          update(payload)
          const chain: Record<string, unknown> = {}
          chain.eq = (...args: unknown[]) => { updateFilters.push(['eq', args]); return chain }
          chain.is = (...args: unknown[]) => { updateFilters.push(['is', args]); return chain }
          chain.select = async () => ({
            data: options.updateError ? null : (options.updateRows ?? [{ id: 'b1' }]),
            error: options.updateError ? { message: options.updateError } : null,
          })
          return chain
        },
      }
    }),
  }
  return { client, update, updateFilters, insert }
}

describe('confirmBookingByPhone', () => {
  it('sets guest_confirmed_at only where still confirmed and unanswered, and audits who did it', async () => {
    const { client, update, updateFilters, insert } = fakeClient({ booking: futureBooking })

    const result = await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })

    expect(result).toEqual({ ok: true })
    expect(update).toHaveBeenCalledWith({ guest_confirmed_at: NOW.toISOString() })
    expect(updateFilters).toContainEqual(['eq', ['id', 'b1']])
    expect(updateFilters).toContainEqual(['eq', ['status', 'confirmed']])
    expect(updateFilters).toContainEqual(['is', ['guest_confirmed_at', null]])
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'u1',
      operation_type: CONFIRMED_BY_PHONE_OPERATION,
      resource_type: 'table_booking',
      resource_id: 'b1',
      operation_status: 'success',
    }))
    expect(CONFIRMED_BY_PHONE_OPERATION).toBe('table_booking.confirmed_by_phone')
  })

  it('refuses a booking that is already confirmed, and writes nothing', async () => {
    const { client, update, insert } = fakeClient({ booking: { ...futureBooking, guest_confirmed_at: '2026-12-12T09:00:00Z' } })
    const result = await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })
    expect(result).toEqual({ ok: false, reason: 'already_confirmed' })
    expect(update).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'pending_payment', 'no_show', 'completed'])('refuses a booking that is %s', async (status) => {
    const { client, update, insert } = fakeClient({ booking: { ...futureBooking, status } })
    const result = await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })
    expect(result).toEqual({ ok: false, reason: 'not_confirmed' })
    expect(update).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it('refuses a booking whose table time has started', async () => {
    const { client, update, insert } = fakeClient({ booking: { ...futureBooking, start_datetime: '2026-12-12T11:00:00Z' } })
    const result = await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })
    expect(result).toEqual({ ok: false, reason: 'started' })
    expect(update).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it('says not_found when the booking cannot be read', async () => {
    const { client } = fakeClient({ booking: null })
    expect(await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })).toEqual({ ok: false, reason: 'not_found' })
  })

  it('reports the real reason when the guest confirmed between the read and the write', async () => {
    const { client, insert } = fakeClient({
      booking: futureBooking,
      updateRows: [],
      rereadBooking: { ...futureBooking, guest_confirmed_at: '2026-12-12T11:59:00Z' },
    })
    const result = await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })
    expect(result).toEqual({ ok: false, reason: 'already_confirmed' })
    expect(insert).not.toHaveBeenCalled()
  })

  it('throws when the booking could not be read or saved, so staff see a failure', async () => {
    await expect(confirmBookingByPhone(fakeClient({ booking: null, readError: 'timeout' }).client as never, { bookingId: 'b1', userId: 'u1', now: NOW })).rejects.toThrow('timeout')
    await expect(confirmBookingByPhone(fakeClient({ booking: futureBooking, updateError: 'denied' }).client as never, { bookingId: 'b1', userId: 'u1', now: NOW })).rejects.toThrow('denied')
  })

  it('still succeeds, and logs, when only the audit row fails', async () => {
    const { logger } = await import('@/lib/logger')
    const { client } = fakeClient({ booking: futureBooking, auditError: 'audit down' })
    const result = await confirmBookingByPhone(client as never, { bookingId: 'b1', userId: 'u1', now: NOW })
    expect(result).toEqual({ ok: true })
    expect(logger.error).toHaveBeenCalled()
  })
})
