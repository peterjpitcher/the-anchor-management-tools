import { describe, expect, it, vi } from 'vitest'

/**
 * Every link a guest is sent is built on the guest host (getGuestAppUrl), whatever base the caller
 * passes in. The callers still pass the management app's URL as `appBaseUrl`; that value must not
 * win, or customers go back to seeing management.orangejelly.co.uk.
 */

const MANAGEMENT = 'https://management.example.test'
const GUEST = 'https://guest.example.test'

vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  getAppUrl: () => MANAGEMENT,
  getGuestAppUrl: () => GUEST,
}))

vi.mock('@/lib/guest/tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/guest/tokens')>()),
  createGuestToken: vi.fn(async () => ({ rawToken: 'tok', hashedToken: 'hash' })),
}))

import {
  createBookingConfirmToken,
  createTableManageToken,
} from '@/lib/table-bookings/manage-booking'
import { createTablePaymentToken } from '@/lib/table-bookings/bookings'
import { createEventManageToken } from '@/lib/events/manage-booking'
import { createEventPaymentToken } from '@/lib/events/event-payments'
import { createPreorderGuestToken } from '@/lib/table-bookings/preorder-guest-token'
import { noShowFollowUpUrl } from '@/lib/table-bookings/no-show-follow-up'

const db = {} as never
const FUTURE = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()

const CASES: ReadonlyArray<readonly [string, () => Promise<string> | string, string]> = [
  [
    'table manage',
    async () =>
      (await createTableManageToken(db, { customerId: 'c', tableBookingId: 'b', appBaseUrl: MANAGEMENT })).url,
    '/g/tok/table-manage',
  ],
  [
    'booking confirm',
    async () =>
      (await createBookingConfirmToken(db, { customerId: 'c', tableBookingId: 'b', appBaseUrl: MANAGEMENT })).url,
    '/g/tok/confirm-booking',
  ],
  [
    'table payment',
    async () =>
      (
        await createTablePaymentToken(db, {
          customerId: 'c',
          tableBookingId: 'b',
          holdExpiresAt: FUTURE,
          appBaseUrl: MANAGEMENT,
        })
      ).url,
    '/g/tok/table-payment',
  ],
  [
    'event manage',
    async () =>
      (await createEventManageToken(db, { customerId: 'c', bookingId: 'b', appBaseUrl: MANAGEMENT })).url,
    '/g/tok/manage-booking',
  ],
  [
    'event payment',
    async () =>
      (
        await createEventPaymentToken(db, {
          customerId: 'c',
          bookingId: 'b',
          holdExpiresAt: FUTURE,
          appBaseUrl: MANAGEMENT,
        })
      ).url,
    '/g/tok/event-payment',
  ],
  [
    'christmas choice',
    async () =>
      (
        await createPreorderGuestToken(db, {
          customerId: 'c',
          tableBookingId: 'b',
          coverId: 'cover',
          expiresAt: FUTURE,
          appBaseUrl: MANAGEMENT,
        })
      ).url,
    '/g/tok/christmas-choice',
  ],
  ['no-show follow-up', () => noShowFollowUpUrl('tok'), '/g/tok/no-show-follow-up'],
]

describe('guest link builders use the guest host', () => {
  it.each(CASES)('%s link', async (_name, build, path) => {
    const url = await build()

    expect(url).toBe(`${GUEST}${path}`)
    expect(url).not.toContain('management')
  })
})
