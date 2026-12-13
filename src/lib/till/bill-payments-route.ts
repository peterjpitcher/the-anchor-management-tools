import { createApiResponse, createErrorResponse } from '@/lib/api/auth'
import { isUuid } from '@/lib/till/bill-payments'
import type { Outcome } from '@/lib/till/bill-payments-service'

/** A service outcome as the route's answer: the usual `{ success, data }` or `{ success, error }` envelope, never cached. */
export function outcomeResponse(outcome: Outcome, method: 'GET' | 'POST'): Response {
  if (outcome.ok) return createApiResponse(outcome.data, outcome.status, {}, method, 'private')
  return createErrorResponse(outcome.message, outcome.code, outcome.status, outcome.details)
}

/** The hold id in the path, or the 400 answer when it is not an id. */
export function readHoldId(value: string): { ok: true; id: string } | { ok: false; response: Response } {
  if (!isUuid(value)) {
    return {
      ok: false,
      response: createErrorResponse('Some fields are missing or not valid', 'VALIDATION_ERROR', 400, {
        fields: ['online_payment_id'],
      }),
    }
  }
  return { ok: true, id: value }
}
