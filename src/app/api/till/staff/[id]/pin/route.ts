import { NextRequest } from 'next/server'
import { z } from 'zod'
import { createApiResponse, createErrorResponse, withTillStaffAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { hashTimeclockPin, verifyTimeclockPin } from '@/lib/timeclock/pin'
import { logAuditEvent } from '@/app/actions/audit'
import { errorFields, loadTillPerson, parseTillBody, tillDeviceFields, toUtcInstant } from '@/lib/till/staff'
import { logger } from '@/lib/logger'

// POST /api/till/staff/{id}/pin   body { pin, device_id, idempotency_key }
//
// A first timeclock PIN chosen at the till, for someone who has none yet (Peter, 29 November
// 2026). The key must hold `write:till_staff_pin` by name. The person must still work here and
// be allowed to use the till.
//
// The PIN is set by ONE conditional update: only while the stored hash is still empty. So two
// tills racing, or a PIN set on the employee screen a moment earlier, can never be overwritten.
// When nothing changed, a retry of the same request (the stored hash verifies against the same
// PIN) gets the stored hash back; anything else is PIN_ALREADY_SET. That is the idempotency: the
// shared idempotency store is deliberately not used, because a stored hash of a 4 digit request
// could be reversed.
//
// Answers { pin_hash, pin_updated_at }. The body, the PIN and the hash are never logged.

const bodySchema = z.object({
  pin: z.string().regex(/^\d{4}$/),
  ...tillDeviceFields,
})

interface PinRow {
  timeclock_pin_hash: string | null
  timeclock_pin_updated_at: string | null
}

function pinAnswer(row: PinRow): Response {
  return createApiResponse(
    { pin_hash: row.timeclock_pin_hash, pin_updated_at: toUtcInstant(row.timeclock_pin_updated_at) },
    200,
    {},
    'POST',
    'private',
  )
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withTillStaffAuth(request, '/api/till/staff/{id}/pin', 'write:till_staff_pin', async () => {
    const { id } = await context.params
    const body = await parseTillBody(request, bodySchema)
    if (!body.ok) return body.response
    const { pin, device_id: deviceId } = body.data

    try {
      const db = createAdminClient()
      const loaded = await loadTillPerson(db, id)
      if (!loaded.ok) return loaded.response

      const pinHash = hashTimeclockPin(pin)
      const { data: changed, error: updateError } = await db
        .from('employees')
        .update({ timeclock_pin_hash: pinHash, timeclock_pin_updated_at: new Date().toISOString() })
        .eq('employee_id', id)
        .is('timeclock_pin_hash', null)
        .select('timeclock_pin_hash, timeclock_pin_updated_at')
      if (updateError) throw updateError

      const row = (changed ?? [])[0] as PinRow | undefined
      if (row) {
        await logAuditEvent({
          operation_type: 'update_timeclock_pin',
          resource_type: 'employee',
          resource_id: id,
          operation_status: 'success',
          additional_info: { pin_set: true, source: 'till', device_id: deviceId },
        })
        return pinAnswer(row)
      }

      // Nothing changed: someone already has a PIN. Read what is stored now, not what was loaded.
      const { data: stored, error: readError } = await db
        .from('employees')
        .select('timeclock_pin_hash, timeclock_pin_updated_at')
        .eq('employee_id', id)
        .maybeSingle()
      if (readError) throw readError

      if (stored?.timeclock_pin_hash && verifyTimeclockPin(pin, stored.timeclock_pin_hash)) {
        return pinAnswer(stored as PinRow)
      }
      return createErrorResponse('This person already has a PIN. Type it to sign in.', 'PIN_ALREADY_SET', 409)
    } catch (error) {
      logger.error('Failed to set a first timeclock PIN from the till', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { employeeId: id, ...errorFields(error) },
      })
      return createErrorResponse('Could not save the PIN', 'INTERNAL_ERROR', 500)
    }
  })
}
