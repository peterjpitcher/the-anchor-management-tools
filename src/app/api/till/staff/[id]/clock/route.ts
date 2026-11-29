import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createApiResponse, createErrorResponse, withTillStaffAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
  toStorableIdempotencyKey,
} from '@/lib/api/idempotency'
import { performClockIn, performClockOut } from '@/lib/timeclock/clock-core'
import { errorFields, loadTillPerson, parseTillBody, tillDeviceFields, toUtcInstant } from '@/lib/till/staff'
import { logger } from '@/lib/logger'

// POST /api/till/staff/{id}/clock   body { action: 'in' | 'out', device_id, idempotency_key }
//
// Clock in and out from the till (Peter, 29 November 2026). The till has already checked the
// person's PIN on its side; AMS trusts the key, which must hold `write:till_staff_clock` by name,
// as the identity check. The person must still work here and be allowed to use the till.
//
// The clock itself is the kiosk's (performClockIn and performClockOut), so linking to the shift,
// clearing the month's payroll approval and alerting the owner work exactly as they do there. A
// refusal the kiosk would show ("Already clocked in. Please clock out first." and so on) is a 409
// carrying AMS's own sentence.
//
// A retry with the same idempotency key gets the first answer again instead of "Already clocked
// in". The key is stored per person and route, and only a success is kept: a refusal or a failure
// lets the key go, so the till can try again.
//
// Answers { action, at, session_id, clocked_in }.

const bodySchema = z.object({
  action: z.enum(['in', 'out']),
  ...tillDeviceFields,
})

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withTillStaffAuth(request, '/api/till/staff/{id}/clock', 'write:till_staff_clock', async () => {
    const { id } = await context.params
    const body = await parseTillBody(request, bodySchema)
    if (!body.ok) return body.response
    const { action, device_id: deviceId, idempotency_key: idempotencyKey } = body.data

    const db = createAdminClient()
    const storedKey = toStorableIdempotencyKey(`till:staff-clock:${id}:${idempotencyKey}`)
    const requestHash = computeIdempotencyRequestHash({ employee_id: id, action, device_id: deviceId })
    let claimed = false

    const letKeyGo = async (): Promise<void> => {
      if (!claimed) return
      try {
        await releaseIdempotencyClaim(db, storedKey, requestHash)
      } catch (error) {
        logger.error('Could not release a till clock idempotency claim', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { employeeId: id, ...errorFields(error) },
        })
      }
    }

    try {
      const loaded = await loadTillPerson(db, id)
      if (!loaded.ok) return loaded.response

      const claim = await claimIdempotencyKey(db, storedKey, requestHash)
      if (claim.state === 'conflict') {
        return createErrorResponse(
          'Idempotency key already used with a different request payload',
          'IDEMPOTENCY_KEY_CONFLICT',
          409,
        )
      }
      if (claim.state === 'in_progress' || (claim.state === 'replay' && (claim.response as { state?: string } | null)?.state === 'processing')) {
        return createErrorResponse('This request is already being processed. Please retry shortly.', 'IDEMPOTENCY_KEY_IN_PROGRESS', 409)
      }
      if (claim.state === 'replay') {
        return createApiResponse(claim.response, 200, {}, 'POST', 'private')
      }
      claimed = true

      const identity = { kind: 'till', deviceId } as const
      const outcome = action === 'in' ? await performClockIn(id, identity) : await performClockOut(id, identity)

      if (outcome.kind === 'refused') {
        await letKeyGo()
        return createErrorResponse(outcome.message, 'CLOCK_REFUSED', 409)
      }
      if (outcome.kind === 'failed') {
        await letKeyGo()
        logger.error('Failed to record a till clock event', {
          error: new Error('Till clock event failed'),
          metadata: { employeeId: id, action, ...errorFields(outcome.cause) },
        })
        return createErrorResponse('Could not record the clock event', 'INTERNAL_ERROR', 500)
      }

      const answer = {
        action,
        at: toUtcInstant(outcome.at) ?? outcome.at,
        session_id: outcome.session.id,
        clocked_in: action === 'in',
      }
      try {
        await persistIdempotencyResponse(db, storedKey, requestHash, answer)
      } catch (error) {
        // The clock event stands. The key stays claimed as processing, so a retry is told
        // IDEMPOTENCY_KEY_IN_PROGRESS for ten minutes and then CLOCK_REFUSED ("Already clocked
        // in" and so on), never clocked twice.
        logger.error('Could not store the answer to a till clock event', {
          error: error instanceof Error ? error : new Error(String(error)),
          metadata: { employeeId: id, action, ...errorFields(error) },
        })
      }
      return createApiResponse(answer, 200, {}, 'POST', 'private')
    } catch (error) {
      await letKeyGo()
      logger.error('Failed to handle a till clock event', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { employeeId: id, action, ...errorFields(error) },
      })
      return createErrorResponse('Could not record the clock event', 'INTERNAL_ERROR', 500)
    }
  })
}
