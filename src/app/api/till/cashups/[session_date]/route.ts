import { NextRequest } from 'next/server'
import { revalidatePath, revalidateTag } from 'next/cache'
import { createApiResponse, createErrorResponse, withTillCashupAuth } from '@/lib/api/auth'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  getIdempotencyKey,
  persistIdempotencyResponse,
  releaseIdempotencyClaim,
} from '@/lib/api/idempotency'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/app/actions/audit'
import { logger } from '@/lib/logger'
import { SYSTEM_USER_ID } from '@/lib/system-user'
import { errorFields, toUtcInstant } from '@/lib/till/staff'
import {
  isRealDate,
  putAnswer,
  readAnswer,
  refusalDetails,
  refusalFromRpcError,
  tillCashupBodySchema,
  toRpcArgs,
  validateSessionDate,
  validationDetails,
  writeDecision,
  type ExistingCashup,
  type ReadRow,
  type TillCashupBody,
  type ValidationDetail,
} from '@/lib/till/cashup'

// /api/till/cashups/{session_date}
//
// The till (OJ-EPOS) sends its end of day count here, one cash-up per trading date (PUT, scope
// `write:till_cashup`), and reads back what this app holds for a date before it lets a manager
// reopen a day (GET, scope `read:till_cashup`): spec part 2 sections 15.6 and 15.7. Both scopes
// must be held by name on the till's own key; the '*' wildcard does not open them. Every answer
// is private (never cached).
//
// The write goes through the `till_upsert_cashup_session` function and never the bare
// upsert_cashup_session_atomic: the create and the till marking are ONE transaction, so a failure
// between them cannot leave a session that looks hand-entered and is refused for ever after.
//
// Nothing the till sends is echoed into an answer or a log except the names of the fields that
// failed. A hand-entered, approved, locked or voided day is refused with 409 CASHUP_NOT_WRITABLE
// and nothing is written; the till's outbox treats that as a business refusal and never retries it.

type Db = ReturnType<typeof createAdminClient>

const ROUTE = '/api/till/cashups/{session_date}'

interface SessionRow extends ExistingCashup {
  till_reference: string | null
  till_taken_over_at: string | null
  updated_at: string
}

class ReadFailure extends Error {
  constructor(readonly what: string, readonly cause: unknown) {
    super(`Could not read ${what}`)
    this.name = 'CashupReadFailure'
  }
}

function logFailure(message: string, error: unknown, metadata: Record<string, unknown> = {}): void {
  logger.error(message, {
    error: error instanceof Error ? error : new Error(String(error)),
    metadata: { ...errorFields(error instanceof ReadFailure ? error.cause : error), ...metadata },
  })
}

function validationResponse(details: ValidationDetail[]): Response {
  return createErrorResponse('The request is not valid', 'VALIDATION_ERROR', 422, details)
}

async function readSiteId(db: Db): Promise<string> {
  const { data, error } = await db.from('sites').select('id').order('created_at', { ascending: true }).limit(1).maybeSingle()
  if (error) throw new ReadFailure('sites', error)
  if (!data) throw new ReadFailure('sites', { message: 'no site row' })
  return data.id as string
}

/** The one row for the site and date, voided ones included. */
async function readSession(db: Db, siteId: string, sessionDate: string): Promise<SessionRow | null> {
  const { data, error } = await db
    .from('cashup_sessions')
    .select('id, status, source, voided_at, till_reference, till_taken_over_at, updated_at')
    .eq('site_id', siteId)
    .eq('session_date', sessionDate)
    .maybeSingle()
  if (error) throw new ReadFailure('cashup_sessions', error)
  return (data as SessionRow | null) ?? null
}

export async function GET(request: NextRequest, context: { params: Promise<{ session_date: string }> }) {
  return withTillCashupAuth(request, ROUTE, 'read:till_cashup', async () => {
    const { session_date: sessionDate } = await context.params
    if (!isRealDate(sessionDate)) {
      return validationResponse([{ field: 'session_date', message: 'not a real date' }])
    }

    try {
      const db = createAdminClient()
      const siteId = await readSiteId(db)
      const row = await readSession(db, siteId, sessionDate)
      const answer = readAnswer(sessionDate, row satisfies ReadRow | null, toUtcInstant)
      return createApiResponse(answer, 200, {}, 'GET', 'private')
    } catch (error) {
      logFailure('Failed to read the till cash-up for a date', error, { what: error instanceof ReadFailure ? error.what : undefined })
      return createErrorResponse('Could not read the cash-up', 'INTERNAL_ERROR', 500)
    }
  })
}

export async function PUT(request: NextRequest, context: { params: Promise<{ session_date: string }> }) {
  return withTillCashupAuth(request, ROUTE, 'write:till_cashup', async () => {
    const { session_date: sessionDate } = await context.params

    const idempotencyKey = getIdempotencyKey(request)
    if (!idempotencyKey) {
      return createErrorResponse('An Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED', 400)
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return createErrorResponse('The request body must be JSON', 'VALIDATION_ERROR', 400)
    }

    // Field names and rules only, never the values sent.
    const details: ValidationDetail[] = []
    const dateProblem = validateSessionDate(sessionDate)
    if (dateProblem) details.push(dateProblem)
    const parsed = tillCashupBodySchema.safeParse(rawBody)
    if (!parsed.success) details.push(...validationDetails(parsed.error))
    if (details.length > 0 || !parsed.success) return validationResponse(details)
    const body: TillCashupBody = parsed.data

    const db = createAdminClient()

    try {
      const { data: employee, error: employeeError } = await db
        .from('employees')
        .select('employee_id')
        .eq('employee_id', body.closed_by_employee_id)
        .maybeSingle()
      if (employeeError) throw new ReadFailure('employees', employeeError)
      if (!employee) {
        return validationResponse([{ field: 'closed_by_employee_id', message: 'no such employee' }])
      }
    } catch (error) {
      logFailure('Failed to check the employee on a till cash-up', error)
      return createErrorResponse('Could not check the cash-up', 'INTERNAL_ERROR', 500)
    }

    // Idempotency, as the parking route does it: the hash is over the path and the body as sent.
    const requestHash = computeIdempotencyRequestHash({ path: `/api/till/cashups/${sessionDate}`, body: rawBody })
    let claim
    try {
      claim = await claimIdempotencyKey(db, idempotencyKey, requestHash)
    } catch (error) {
      logFailure('Failed to claim the idempotency key of a till cash-up', error)
      return createErrorResponse('Could not process the cash-up', 'INTERNAL_ERROR', 500)
    }
    if (claim.state === 'replay') {
      return createApiResponse(claim.response, 200, {}, 'PUT', 'private')
    }
    if (claim.state === 'conflict') {
      return createErrorResponse('Idempotency key already used with a different request payload', 'IDEMPOTENCY_KEY_CONFLICT', 409)
    }
    if (claim.state === 'in_progress') {
      return createErrorResponse('This request is already being processed. Please retry shortly.', 'IDEMPOTENCY_KEY_IN_PROGRESS', 409)
    }

    // From here the claim is held. Every answer other than 200 gives it back first, so the till's
    // retry is a fresh attempt. A failed release is logged and never hides the answer.
    const refuse = async (response: Response): Promise<Response> => {
      try {
        await releaseIdempotencyClaim(db, idempotencyKey, requestHash)
      } catch (releaseError) {
        logFailure('A till cash-up idempotency claim could not be released', releaseError)
      }
      return response
    }
    const internalError = (message: string) => refuse(createErrorResponse(message, 'INTERNAL_ERROR', 500))
    const notWritable = (decision: Extract<ReturnType<typeof writeDecision>, { action: 'refuse' }>, held: SessionRow | null) => {
      // A manager took this day over by hand (A16): the till may not overwrite it. The answer is
      // unchanged; the log says why, so the refused cash-up fault is easy to trace.
      if (decision.reason === 'manual_session' && held?.till_taken_over_at) {
        logger.warn('The till sent a cash-up day that was taken over by hand', {
          metadata: { session_date: sessionDate, session_id: held.id },
        })
      }
      return refuse(createErrorResponse('This cash-up cannot be written', 'CASHUP_NOT_WRITABLE', 409, refusalDetails(decision)))
    }

    let siteId: string
    let decision: ReturnType<typeof writeDecision>
    let heldRow: SessionRow | null = null
    try {
      siteId = await readSiteId(db)
      heldRow = await readSession(db, siteId, sessionDate)
      decision = writeDecision(heldRow)
    } catch (error) {
      logFailure('Failed to read the cash-up row before a till write', error)
      return internalError('Could not process the cash-up')
    }
    if (decision.action === 'refuse') return notWritable(decision, heldRow)

    const callRpc = (existingId: string | null) =>
      db.rpc('till_upsert_cashup_session', toRpcArgs(body, { existingId, siteId, sessionDate }) as never)

    let existingId = decision.action === 'replace' ? decision.sessionId : null
    let replaced = decision.action === 'replace'
    let outcome = await callRpc(existingId)

    if (outcome.error) {
      const refusal = refusalFromRpcError(outcome.error)
      if (!refusal) {
        logFailure('The till cash-up write failed', outcome.error)
        return internalError('Could not save the cash-up')
      }

      // A row made, or changed, between the read and the write. Take the reason from what is
      // there now: it may be hand-entered, voided, approved, or another till write that won.
      let again: ReturnType<typeof writeDecision>
      let againRow: SessionRow | null = null
      try {
        againRow = await readSession(db, siteId, sessionDate)
        again = writeDecision(againRow)
      } catch (error) {
        logFailure('Failed to re-read the cash-up row after a refused till write', error)
        return internalError('Could not process the cash-up')
      }
      if (again.action === 'refuse') return notWritable(again, againRow)
      if (again.action === 'create') {
        // The row that stopped us has gone again. Nothing is written; the till retries.
        logFailure('The till cash-up write was refused for a row that is no longer there', outcome.error)
        return internalError('Could not save the cash-up')
      }

      existingId = again.sessionId
      replaced = true
      outcome = await callRpc(existingId)
      if (outcome.error) {
        logFailure('The till cash-up write failed on its second try', outcome.error)
        return internalError('Could not save the cash-up')
      }
    }

    const sessionId = outcome.data as unknown as string | null
    if (!sessionId) {
      logFailure('The till cash-up write returned no session id', new Error('no session id'))
      return internalError('Could not save the cash-up')
    }

    // The over £5 sales gap note and the permission checks of the hand-entry action are not applied
    // (AD-13): this key is the permission, and the gap is shown to the approving manager.
    try {
      await logAuditEvent({
        user_id: SYSTEM_USER_ID,
        operation_type: replaced ? 'update' : 'create',
        resource_type: 'cashup_session',
        resource_id: sessionId,
        operation_status: 'success',
        additional_info: {
          source: 'oj_epos',
          till_reference: body.till_reference,
          close_no: body.close_no,
          closed_by_employee_id: body.closed_by_employee_id,
        },
      })
    } catch (auditError) {
      // The cash-up is written. A lost audit row must not make the till send it again.
      logFailure('The till cash-up audit entry could not be written', auditError)
    }

    // The staff dashboard caches its cashing-up card under the 'dashboard' tag (dashboard-data.ts),
    // and the cashing-up pages render on request; both must show the till's write straight away,
    // as they do after a hand-entered save.
    try {
      revalidateTag('dashboard', { expire: 0 })
      revalidatePath('/cashing-up')
    } catch (revalidateError) {
      logFailure('The dashboard cache could not be refreshed after a till cash-up', revalidateError)
    }

    const answer = {
      success: true,
      data: putAnswer({ sessionId, siteId, sessionDate, status: body.status, replaced }),
    }
    try {
      await persistIdempotencyResponse(db, idempotencyKey, requestHash, answer)
    } catch (persistError) {
      // The cash-up is written; a retry replays as a replace of the same row, which is safe.
      logFailure('The till cash-up answer could not be stored for replay', persistError)
    }

    return createApiResponse(answer, 200, {}, 'PUT', 'private')
  })
}
