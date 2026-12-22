import { headers } from 'next/headers'
import { NextRequest } from 'next/server'
import {
  isDistributedRateLimitExhausted,
  recordDistributedRateLimitHit,
} from '@/lib/distributed-rate-limit'

/**
 * Wrong-PIN lockout for the public timeclock kiosk. A four-digit PIN has only 10,000 values, so
 * wrong guesses are counted (across every server copy when Upstash is set up) per employee and
 * per address, and further PIN entries are refused once either allowance is used up.
 *
 * Per employee: 5 wrong PINs in 15 minutes locks that person's PIN entry until the oldest miss
 * slides out of the window. Per address: higher, because the kiosk is one shared iPad and every
 * member of staff types on it; it stops someone working through many employees from one place.
 *
 * Only wrong PINs are counted, never a correct one, so a normal shift change never trips it.
 */

export const PIN_LOCKOUT_MINUTES = 15

const EMPLOYEE_LIMIT = {
  prefix: 'timeclock-pin-fail:employee',
  window: `${PIN_LOCKOUT_MINUTES} m`,
  max: 5,
} as const

const ADDRESS_LIMIT = {
  prefix: 'timeclock-pin-fail:ip',
  window: `${PIN_LOCKOUT_MINUTES} m`,
  max: 30,
} as const

export const PIN_LOCKED_MESSAGE = `Too many wrong PINs. Try again in ${PIN_LOCKOUT_MINUTES} minutes, or ask a manager.`

/** The rate-limit helpers read the caller's address from a request; a server action has headers. */
async function currentRequest(): Promise<NextRequest> {
  let incoming: Headers
  try {
    incoming = new Headers(await headers())
  } catch {
    // Outside a request (a script or a test) there is no address: count against 'unknown'.
    incoming = new Headers()
  }
  return new NextRequest('https://timeclock.invalid/', { headers: incoming })
}

function employeeLimit(employeeId: string) {
  return { ...EMPLOYEE_LIMIT, identifier: `employee:${employeeId}` }
}

/** True when PIN entry is locked for this employee, or for the address the request came from. */
export async function isPinEntryLocked(employeeId: string): Promise<boolean> {
  const request = await currentRequest()
  const [employeeLocked, addressLocked] = await Promise.all([
    isDistributedRateLimitExhausted(request, employeeLimit(employeeId)),
    isDistributedRateLimitExhausted(request, { ...ADDRESS_LIMIT }),
  ])
  return employeeLocked || addressLocked
}

/** Counts one wrong PIN against the employee and the address. Never throws. */
export async function recordWrongPin(employeeId: string): Promise<void> {
  const request = await currentRequest()
  await Promise.all([
    recordDistributedRateLimitHit(request, employeeLimit(employeeId)),
    recordDistributedRateLimitHit(request, { ...ADDRESS_LIMIT }),
  ])
}
