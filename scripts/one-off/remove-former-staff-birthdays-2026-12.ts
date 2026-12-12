/**
 * Removes the yearly birthday entry from the shared operations calendar for everyone already
 * marked as Former.
 *
 * Until 11 December 2026, marking someone as Former through the separation flow (the button or
 * the nightly job) never removed their birthday, so leavers kept showing up on the calendar: a
 * bartender who worked one shift in September appeared on 11 December. The flow now removes it
 * (src/lib/employees/separation.ts); this clears the ones left behind before that fix.
 *
 * Owner approved 11 December 2026 ("Yes, fix and clear").
 *
 * Dry run by default: lists which former staff still have an entry. RUN_REMOVE_FORMER_BIRTHDAYS=true
 * deletes them. Calendar entries only; no database rows change.
 */
import { config } from 'dotenv'

config({ path: '.env.local' })

import { createHash } from 'crypto'
import { assertScriptMutationAllowed } from '@/lib/script-mutation-safety'
import { createAdminClient } from '@/lib/supabase/admin'
import { getOAuth2Client } from '@/lib/google-calendar'
import { getSharedOperationsCalendarId } from '@/lib/google-calendar-targets'
import { deleteBirthdayCalendarEvent } from '@/lib/google-calendar-birthdays'

// The same id src/lib/google-calendar-birthdays.ts derives from the employee id.
function birthdayEventId(employeeId: string): string {
  return `b${createHash('sha1').update(employeeId).digest('hex')}`
}

function errorCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'number' ? code : undefined
}

async function main(): Promise<void> {
  const apply = process.env.RUN_REMOVE_FORMER_BIRTHDAYS === 'true'
  if (apply) {
    assertScriptMutationAllowed({ scriptName: 'remove-former-staff-birthdays', envVar: 'RUN_REMOVE_FORMER_BIRTHDAYS' })
  }

  const supabase = createAdminClient()
  const { data: leavers, error } = await supabase
    .from('employees')
    .select('employee_id, first_name, last_name')
    .eq('status', 'Former')
    .not('date_of_birth', 'is', null)
    .order('last_name')
  if (error) throw new Error(`Could not load former staff: ${error.message}`)

  const { google } = await import('@/lib/google-calendar-api')
  const calendar = google.calendar('v3')
  const auth = await getOAuth2Client()
  const calendarId = getSharedOperationsCalendarId()

  let onCalendar = 0
  let removed = 0
  let failed = 0
  for (const leaver of leavers ?? []) {
    const name = `${leaver.first_name} ${leaver.last_name}`
    let present = false
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the app's auth client type differs from googleapis' own
      const { data } = await calendar.events.get({ auth: auth as any, calendarId, eventId: birthdayEventId(leaver.employee_id) })
      present = data.status !== 'cancelled'
    } catch (getError) {
      const code = errorCode(getError)
      if (code !== 404 && code !== 410) throw getError
    }

    if (!present) {
      console.warn(`not on calendar: ${name}`)
      continue
    }
    onCalendar++
    if (!apply) {
      console.warn(`ON CALENDAR (would remove): ${name}`)
      continue
    }
    const ok = await deleteBirthdayCalendarEvent(leaver.employee_id)
    if (ok) {
      removed++
      console.warn(`removed: ${name}`)
    } else {
      failed++
      console.error(`FAILED to remove: ${name}`)
    }
  }

  console.warn(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', formerWithBirthday: leavers?.length ?? 0, onCalendar, removed, failed }))
  if (failed > 0) process.exit(1)
}

main().catch((mainError) => {
  console.error(mainError)
  process.exit(2)
})
