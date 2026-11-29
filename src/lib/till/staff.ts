import { z } from 'zod'
import { createErrorResponse } from '@/lib/api/auth'
import type { createAdminClient } from '@/lib/supabase/admin'
import { isCurrentStaff } from '@/lib/employees/current-staff'

/**
 * Shared by the till's staff routes (OJ-EPOS spec part 2 section 15.4 and the first PIN and clock
 * routes Peter approved on 29 November 2026): the till role, who may use the till, and the
 * per-person checks the PIN and clock routes make before they write anything.
 *
 * Every answer is built with createErrorResponse, so it is never cached. Nothing here logs a
 * request body, a PIN or a PIN hash.
 */

type Db = ReturnType<typeof createAdminClient>

export const TILL_ROLES = ['staff', 'supervisor', 'manager'] as const
export type TillRole = (typeof TILL_ROLES)[number]

/** Till role as stored, or `staff` for no row or anything unexpected (AC-PERM-07). */
export function tillRoleOf(value: string | null | undefined): TillRole {
  return (TILL_ROLES as readonly string[]).includes(value ?? '') ? (value as TillRole) : 'staff'
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The fields every till write carries besides its own. */
export const tillDeviceFields = {
  device_id: z.string().trim().min(1).max(200),
  idempotency_key: z.string().trim().min(1).max(200),
}

/**
 * A stored instant as a UTC ISO string ending in Z, as the spec asks ("Instants are UTC ISO
 * strings"). PostgREST sends timestamptz with a +00:00 offset. Null stays null.
 */
export function toUtcInstant(value: string | null | undefined): string | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

export interface SupabaseErrorFields {
  code?: string
  message?: string
  details?: string
  hint?: string
}

/** A database read failed. Carries the error's fields to the log, which JSON.stringify hides. */
export class TillStaffReadError extends Error {
  constructor(readonly what: string, readonly cause: SupabaseErrorFields) {
    super(`Could not read ${what}: ${cause.message ?? 'unknown error'}`)
    this.name = 'TillStaffReadError'
  }
}

/** The log fields of a Supabase error, field by field. Never the request body. */
export function errorFields(error: unknown): SupabaseErrorFields {
  const cause = error instanceof TillStaffReadError ? error.cause : (error as SupabaseErrorFields | null)
  return { code: cause?.code, message: cause?.message, details: cause?.details, hint: cause?.hint }
}

function validationError(message: string, fields?: string[]): Response {
  return createErrorResponse(message, 'VALIDATION_ERROR', 400, fields && fields.length ? { fields } : undefined)
}

/**
 * Parses a JSON body against `schema`. A refusal names only the fields that failed, never the
 * values sent, so a PIN never comes back in an answer or reaches a log.
 */
export async function parseTillBody<T extends z.ZodTypeAny>(
  request: Request,
  schema: T,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return { ok: false, response: validationError('The request body must be JSON') }
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'body'))]
    return { ok: false, response: validationError('Some fields are missing or not valid', fields) }
  }
  return { ok: true, data: parsed.data }
}

interface TillPerson {
  employee_id: string
  timeclock_pin_hash: string | null
  timeclock_pin_updated_at: string | null
}

export type TillPersonResult = { ok: true; person: TillPerson } | { ok: false; response: Response }

const NOT_FOUND_MESSAGE = 'This person was not found in the management app.'

/**
 * The person a till write is for: they must exist, still work here (isCurrentStaff, today in
 * London) and not have till access switched off. Throws TillStaffReadError when the database
 * cannot answer, so the route answers 500 rather than a refusal it cannot stand behind.
 */
export async function loadTillPerson(db: Db, employeeId: string): Promise<TillPersonResult> {
  if (!UUID_PATTERN.test(employeeId)) {
    return { ok: false, response: createErrorResponse(NOT_FOUND_MESSAGE, 'STAFF_NOT_FOUND', 404) }
  }

  const [employeeResult, accessResult] = await Promise.all([
    db
      .from('employees')
      .select('employee_id, status, employment_end_date, timeclock_pin_hash, timeclock_pin_updated_at')
      .eq('employee_id', employeeId)
      .maybeSingle(),
    db.from('till_staff_access').select('is_enabled').eq('employee_id', employeeId).maybeSingle(),
  ])
  if (employeeResult.error) throw new TillStaffReadError('employees', employeeResult.error)
  if (accessResult.error) throw new TillStaffReadError('till_staff_access', accessResult.error)

  const employee = employeeResult.data
  if (!employee) {
    return { ok: false, response: createErrorResponse(NOT_FOUND_MESSAGE, 'STAFF_NOT_FOUND', 404) }
  }
  if (!isCurrentStaff(employee)) {
    return {
      ok: false,
      response: createErrorResponse('This person no longer works here.', 'STAFF_NOT_CURRENT', 404),
    }
  }
  if (accessResult.data?.is_enabled === false) {
    return {
      ok: false,
      response: createErrorResponse(
        'This person is not allowed to use the till. A manager can change that on their employee page.',
        'TILL_ACCESS_OFF',
        403,
      ),
    }
  }

  return {
    ok: true,
    person: {
      employee_id: employee.employee_id,
      timeclock_pin_hash: employee.timeclock_pin_hash ?? null,
      timeclock_pin_updated_at: employee.timeclock_pin_updated_at ?? null,
    },
  }
}
