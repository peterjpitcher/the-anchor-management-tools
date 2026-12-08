import { NextRequest } from 'next/server'
import { createApiResponse, createErrorResponse, withTillStaffAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { TillStaffReadError, errorFields, toUtcInstant } from '@/lib/till/staff'
import { isValidIsoDate, shiftIsoDate, whenLondonClockReaches } from '@/lib/dateUtils'
import { logger } from '@/lib/logger'

// GET /api/till/staff/clock-sessions?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Every clock session (clock in and clock out) for a run of London calendar dates, read by the
// till's tips and service charge report and never stored there (Peter, 8 December 2026). Read
// only: nothing is written. Called server to server with the till's staff key, which must hold
// `read:till_staff` by name, the same scope as the staff list and clocked-in; the '*' wildcard
// does not open it.
//
// The window runs from 00:00 London time on `from` to 06:00 London time on the day after `to`, so
// a late close after midnight on the last day is caught. A session is listed when any part of it
// falls in that window: it began before the window ends and either is still open or ended after
// the window starts.
//
// Answers { generated_at, sessions: [{ employee_id, session_id, first_name, last_name,
// clock_in_at, clock_out_at }] }, earliest clock in first. Instants are UTC ISO strings ending in
// Z; clock_out_at is null while the person is still clocked in. first_name is the preferred name
// when set, as on the till's staff list, so leavers who have dropped off that list can still be
// named. A failed read is a 500, never an empty list, so the report never shows "nobody worked"
// when it does not know.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_DAYS_APART = 400

interface SessionRow {
  id: string
  employee_id: string
  clock_in_at: string
  clock_out_at: string | null
  employees: { first_name: string | null; last_name: string | null; preferred_name: string | null } | null
}

type Window = { ok: true; startIso: string; endIso: string } | { ok: false; message: string }

/** The London window for from..to, or the plain sentence a 400 answers with. */
function windowFor(from: string | null, to: string | null): Window {
  if (!from || !to) return { ok: false, message: 'Give both from and to as dates, YYYY-MM-DD' }
  if (!ISO_DATE.test(from) || !isValidIsoDate(from)) return { ok: false, message: 'from must be a real date, YYYY-MM-DD' }
  if (!ISO_DATE.test(to) || !isValidIsoDate(to)) return { ok: false, message: 'to must be a real date, YYYY-MM-DD' }
  if (from > to) return { ok: false, message: 'from must be on or before to' }
  const latestTo = shiftIsoDate(from, MAX_DAYS_APART)
  if (!latestTo || to > latestTo) {
    return { ok: false, message: `from and to must be at most ${MAX_DAYS_APART} days apart` }
  }
  const dayAfterTo = shiftIsoDate(to, 1)
  const start = whenLondonClockReaches(from, '00:00')
  const end = dayAfterTo ? whenLondonClockReaches(dayAfterTo, '06:00') : null
  if (!start || !end) return { ok: false, message: 'from and to must be real dates, YYYY-MM-DD' }
  return { ok: true, startIso: start.toISOString(), endIso: end.toISOString() }
}

/** Every session overlapping the window, or a TillStaffReadError. Never a partial list. */
async function readSessions(
  db: ReturnType<typeof createAdminClient>,
  startIso: string,
  endIso: string,
): Promise<SessionRow[]> {
  let failure: { message: string } | null = null
  try {
    return await fetchAllRows<SessionRow>(
      async (from, to) => {
        const result = await db
          .from('timeclock_sessions')
          .select(
            'id, employee_id, clock_in_at, clock_out_at, employees!timeclock_sessions_employee_id_fkey(first_name, last_name, preferred_name)',
          )
          .lt('clock_in_at', endIso)
          .or(`clock_out_at.is.null,clock_out_at.gt."${startIso}"`)
          .order('clock_in_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
        if (result.error) failure = result.error
        return result as unknown as { data: SessionRow[] | null; error: { message: string } | null }
      },
      { label: 'till clock sessions' },
    )
  } catch (error) {
    throw new TillStaffReadError(
      'timeclock_sessions',
      failure ?? { message: error instanceof Error ? error.message : String(error) },
    )
  }
}

function clean(value: string | null | undefined): string {
  return (value ?? '').trim()
}

export async function GET(request: NextRequest) {
  return withTillStaffAuth(request, '/api/till/staff/clock-sessions', 'read:till_staff', async () => {
    const window = windowFor(request.nextUrl.searchParams.get('from'), request.nextUrl.searchParams.get('to'))
    if (!window.ok) return createErrorResponse(window.message, 'VALIDATION_ERROR', 400)

    try {
      const rows = await readSessions(createAdminClient(), window.startIso, window.endIso)
      const sessions = rows.map((row) => ({
        employee_id: row.employee_id,
        session_id: row.id,
        first_name: clean(row.employees?.preferred_name) || clean(row.employees?.first_name),
        last_name: clean(row.employees?.last_name),
        clock_in_at: toUtcInstant(row.clock_in_at) ?? row.clock_in_at,
        clock_out_at: toUtcInstant(row.clock_out_at),
      }))
      return createApiResponse({ generated_at: new Date().toISOString(), sessions }, 200, {}, 'GET', 'private')
    } catch (error) {
      logger.error('Failed to load clock sessions for the till', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { ...errorFields(error) },
      })
      return createErrorResponse('Could not load clock sessions', 'INTERNAL_ERROR', 500)
    }
  })
}
