import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Calendar link versions (migration 20261219163000). A link's token is the HMAC of the person's id
 * and this number (src/lib/portal/calendar-token.ts); bumping the number resets the link, and 0 is
 * the original link. Read and written with the service role: the feed routes are public and
 * token-gated, and the reset actions do their own permission checks.
 */

/** The manager rota feed version for an auth user. 0 when they have never reset it; null when the read failed. */
export async function getRotaFeedTokenVersion(userId: string): Promise<number | null> {
  const { data, error } = await createAdminClient()
    .from('profiles')
    .select('rota_feed_token_version')
    .eq('id', userId)
    .maybeSingle()
  if (error) {
    console.error('[calendar-link] Failed to read the rota feed link version:', { code: error.code, message: error.message })
    return null
  }
  return data?.rota_feed_token_version ?? 0
}

/** Moves the person's rota feed link to a new version, so the old address stops working. */
export async function bumpRotaFeedTokenVersion(userId: string): Promise<{ version: number } | { error: string }> {
  const current = await getRotaFeedTokenVersion(userId)
  if (current === null) return { error: 'Could not reset the calendar link. Please try again.' }
  const next = current + 1
  const { error } = await createAdminClient()
    .from('profiles')
    .upsert({ id: userId, rota_feed_token_version: next }, { onConflict: 'id' })
  if (error) {
    console.error('[calendar-link] Failed to reset the rota feed link:', { code: error.code, message: error.message })
    return { error: 'Could not reset the calendar link. Please try again.' }
  }
  return { version: next }
}

/** Moves an employee's staff portal calendar link to a new version, so the old address stops working. */
export async function bumpEmployeeCalendarTokenVersion(employeeId: string): Promise<{ version: number } | { error: string }> {
  const admin = createAdminClient()
  const { data, error } = await admin
    .from('employees')
    .select('calendar_token_version')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) {
    console.error('[calendar-link] Failed to read the portal calendar link version:', { code: error.code, message: error.message })
    return { error: 'Could not reset the calendar link. Please try again.' }
  }
  if (!data) return { error: 'Employee not found' }
  const next = (data.calendar_token_version ?? 0) + 1
  const { error: updateError } = await admin
    .from('employees')
    .update({ calendar_token_version: next })
    .eq('employee_id', employeeId)
  if (updateError) {
    console.error('[calendar-link] Failed to reset the portal calendar link:', { code: updateError.code, message: updateError.message })
    return { error: 'Could not reset the calendar link. Please try again.' }
  }
  return { version: next }
}
