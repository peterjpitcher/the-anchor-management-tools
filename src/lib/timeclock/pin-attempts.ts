import { NextRequest } from 'next/server'
import { headers } from 'next/headers'
import {
  distributedRateLimitRetryAfterSeconds,
  recordDistributedRateLimitHit,
} from '@/lib/distributed-rate-limit'

/**
 * Wrong-PIN lockout for the public /timeclock kiosk.
 *
 * A PIN is four digits, so without a limit anyone at the kiosk (or anyone who finds the page) can
 * try all 10,000 for a person. Only wrong PINs are counted, and they are counted twice: against
 * the person whose card was tapped, and against the address the guesses come from, so one device
 * cannot walk through everyone's PIN either. The pub's own iPad shares one address with every
 * member of staff, so that limit is set well above what a busy changeover produces.
 *
 * Counted across every server copy when Upstash is configured, per copy otherwise (see
 * src/lib/distributed-rate-limit.ts).
 */

const WINDOW = '15 m' as const

const PIN_EMPLOYEE_LIMIT = { prefix: 'timeclock-pin-employee', window: WINDOW, max: 5 }
const PIN_ADDRESS_LIMIT = { prefix: 'timeclock-pin-address', window: WINDOW, max: 30 }

async function kioskRequest(): Promise<{ request: NextRequest; address: string }> {
  let address = 'unknown'
  try {
    const list = await headers()
    address =
      list.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      list.get('x-real-ip') ||
      list.get('cf-connecting-ip') ||
      'unknown'
  } catch {
    // Outside a request (tests, scripts) there are no headers; every caller shares one bucket.
  }
  return { request: new NextRequest('http://localhost/timeclock', { headers: { 'x-forwarded-for': address } }), address }
}

function pinLockoutText(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60))
  return `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'} or ask a manager.`
}

/** The refusal to show when this person, or this device, is locked out; null when they may try. */
export async function pinLockoutMessage(employeeId: string): Promise<string | null> {
  const { request } = await kioskRequest()
  const [forEmployee, forAddress] = await Promise.all([
    distributedRateLimitRetryAfterSeconds(request, { ...PIN_EMPLOYEE_LIMIT, identifier: `employee:${employeeId}` }),
    distributedRateLimitRetryAfterSeconds(request, PIN_ADDRESS_LIMIT),
  ])
  const wait = Math.max(forEmployee ?? 0, forAddress ?? 0)
  return wait > 0 ? pinLockoutText(wait) : null
}

/** Counts one wrong PIN against the person and the device, and logs it. Never throws. */
export async function recordWrongPin(employeeId: string): Promise<void> {
  const { request, address } = await kioskRequest()
  console.warn('[timeclock] Wrong PIN entered', { employeeId, address })
  await Promise.all([
    recordDistributedRateLimitHit(request, { ...PIN_EMPLOYEE_LIMIT, identifier: `employee:${employeeId}` }),
    recordDistributedRateLimitHit(request, PIN_ADDRESS_LIMIT),
  ])
}
