import { NextRequest } from 'next/server'
import { createApiResponse, createErrorResponse, withTillStaffAuth } from '@/lib/api/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/supabase/paged-read'
import { TillStaffReadError, errorFields, toUtcInstant } from '@/lib/till/staff'
import { logger } from '@/lib/logger'

// GET /api/till/staff/clocked-in
//
// Who is clocked in now, for the till's clock band (Peter, 30 November 2026: clocking on the till
// works like the FOH page, a Clock in button and everybody clocked in listed beside it, and the
// clock data stays here because payroll reads it). Called server to server with the till's staff
// key, which must hold `read:till_staff` by name. The till asks once a minute while its screen is
// showing, and after each clock, so a clock made on the FOH page or the kiosk shows within a minute.
//
// Answers { generated_at, clocked_in: [{ employee_id, session_id, clock_in_at }] }, one row per
// open session, earliest first. Names are not sent: the till already holds them from the staff
// list. A failed read is a 500, never an empty list, so the till never shows "nobody clocked in"
// when it does not know.

interface OpenSessionRow {
  id: string
  employee_id: string
  clock_in_at: string
}

/** Every open session, or a TillStaffReadError. Never a partial list. */
async function readOpenSessions(db: ReturnType<typeof createAdminClient>): Promise<OpenSessionRow[]> {
  let failure: { message: string } | null = null
  try {
    return await fetchAllRows<OpenSessionRow>(
      async (from, to) => {
        const result = await db
          .from('timeclock_sessions')
          .select('id, employee_id, clock_in_at')
          .is('clock_out_at', null)
          .order('clock_in_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
        if (result.error) failure = result.error
        return result
      },
      { label: 'till clocked in' },
    )
  } catch (error) {
    throw new TillStaffReadError(
      'timeclock_sessions',
      failure ?? { message: error instanceof Error ? error.message : String(error) },
    )
  }
}

export async function GET(request: NextRequest) {
  return withTillStaffAuth(request, '/api/till/staff/clocked-in', 'read:till_staff', async () => {
    try {
      const rows = await readOpenSessions(createAdminClient())
      const clockedIn = rows.map((row) => ({
        employee_id: row.employee_id,
        session_id: row.id,
        clock_in_at: toUtcInstant(row.clock_in_at) ?? row.clock_in_at,
      }))
      return createApiResponse({ generated_at: new Date().toISOString(), clocked_in: clockedIn }, 200, {}, 'GET', 'private')
    } catch (error) {
      logger.error('Failed to load who is clocked in for the till', {
        error: error instanceof Error ? error : new Error(String(error)),
        metadata: { ...errorFields(error) },
      })
      return createErrorResponse('Could not load who is clocked in', 'INTERNAL_ERROR', 500)
    }
  })
}
