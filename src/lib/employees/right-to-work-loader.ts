import { createAdminClient } from '@/lib/supabase/admin'
import { getTodayIsoDate } from '@/lib/dateUtils'
import {
  evaluateRightToWork,
  isRightToWorkBlocked,
  type RightToWorkRecord,
  type RightToWorkStatus,
} from '@/lib/employees/right-to-work'

/**
 * Database reads for the right to work rule (src/lib/employees/right-to-work.ts), and the
 * enforce-for-everyone switch.
 *
 * The switch is stored the way the app stores its other switches (training, kitchen pacing): one
 * `system_settings` row, value `{ "value": true }`. Only the boolean true means on. A missing row,
 * any other value or a failed read is OFF: not knowing the setting never locks the whole team out.
 * Changing it is the permission-checked, audited action in src/app/actions/right-to-work-settings.ts.
 *
 * Server only (admin client).
 */

export const RIGHT_TO_WORK_ENFORCE_SETTING_KEY = 'right_to_work_enforce_for_everyone'
export const RIGHT_TO_WORK_ENFORCE_SETTING_DESCRIPTION =
  'Right to work: refuse rota shifts and clock-in for anyone with no valid recorded check, including existing staff. Off unless set to true.'

type AdminClient = ReturnType<typeof createAdminClient>

export type RightToWorkEnforceSetting =
  | { readable: true; enabled: boolean; updatedAt: string | null }
  | { readable: false; enabled: false; error: string }

/** True only for the boolean true, bare or wrapped as `{ value: true }`. */
export function isEnforceValueOn(value: unknown): boolean {
  if (value === true) return true
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return (value as Record<string, unknown>).value === true
  }
  return false
}

export async function readRightToWorkEnforceSetting(supabase?: AdminClient): Promise<RightToWorkEnforceSetting> {
  try {
    const client = supabase ?? createAdminClient()
    const { data, error } = await client
      .from('system_settings')
      .select('value, updated_at')
      .eq('key', RIGHT_TO_WORK_ENFORCE_SETTING_KEY)
      .maybeSingle()
    if (error) return { readable: false, enabled: false, error: error.message || 'The setting could not be read' }
    if (!data) return { readable: true, enabled: false, updatedAt: null }
    const row = data as { value: unknown; updated_at: string | null }
    return { readable: true, enabled: isEnforceValueOn(row.value), updatedAt: row.updated_at ?? null }
  } catch (error) {
    return { readable: false, enabled: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function writeRightToWorkEnforceSetting(
  enabled: boolean,
  supabase?: AdminClient,
): Promise<{ enabled: boolean; updatedAt: string }> {
  if (typeof enabled !== 'boolean') throw new Error('The right to work setting must be true or false')
  const client = supabase ?? createAdminClient()
  const updatedAt = new Date().toISOString()
  const { error } = await client.from('system_settings').upsert(
    {
      key: RIGHT_TO_WORK_ENFORCE_SETTING_KEY,
      value: { value: enabled },
      description: RIGHT_TO_WORK_ENFORCE_SETTING_DESCRIPTION,
      updated_at: updatedAt,
    },
    { onConflict: 'key' },
  )
  if (error) throw new Error(`The right to work setting could not be saved: ${error.message}`)
  return { enabled, updatedAt }
}

export interface RightToWorkPersonRow {
  employee_id: string
  first_name?: string | null
  last_name?: string | null
  preferred_name?: string | null
  status?: string | null
  employment_end_date?: string | null
  onboarding_completed_at?: string | null
  created_at?: string | null
}

export interface RightToWorkVerdict {
  status: RightToWorkStatus
  blocked: boolean
  record: RightToWorkRecord | null
}

export type RightToWorkLoad =
  | { ok: true; enforceForEveryone: boolean; verdicts: Map<string, RightToWorkVerdict> }
  | { ok: false; error: string }

export const RIGHT_TO_WORK_PERSON_COLUMNS =
  'employee_id, first_name, last_name, preferred_name, status, employment_end_date, onboarding_completed_at, created_at'

/**
 * One batched read of the people and their checks. A failed read of either returns `ok: false`:
 * the callers refuse rather than let someone through on a guess. (Only the switch fails open to
 * "off", because off is its documented default.)
 */
export async function loadRightToWorkVerdicts(
  admin: AdminClient,
  people: RightToWorkPersonRow[],
  today: string = getTodayIsoDate(),
): Promise<RightToWorkLoad> {
  if (people.length === 0) return { ok: true, enforceForEveryone: false, verdicts: new Map() }

  const ids = [...new Set(people.map((person) => person.employee_id))]
  const [recordsResult, setting] = await Promise.all([
    admin
      .from('employee_right_to_work')
      .select('employee_id, check_method, verification_date, document_expiry_date')
      .in('employee_id', ids),
    readRightToWorkEnforceSetting(admin),
  ])
  if (recordsResult.error) {
    console.error('[right-to-work] Could not read right to work records:', {
      code: recordsResult.error.code,
      message: recordsResult.error.message,
    })
    return { ok: false, error: 'Could not check right to work records. Please try again.' }
  }

  const records = new Map<string, RightToWorkRecord>()
  for (const row of (recordsResult.data ?? []) as Array<RightToWorkRecord & { employee_id: string }>) {
    records.set(row.employee_id, {
      check_method: row.check_method,
      verification_date: row.verification_date,
      document_expiry_date: row.document_expiry_date,
    })
  }

  const verdicts = new Map<string, RightToWorkVerdict>()
  for (const person of people) {
    const record = records.get(person.employee_id) ?? null
    verdicts.set(person.employee_id, {
      record,
      status: evaluateRightToWork(record, today),
      blocked: isRightToWorkBlocked(
        { onboarding_completed_at: person.onboarding_completed_at, created_at: person.created_at, record },
        { today, enforceForEveryone: setting.enabled },
      ),
    })
  }
  return { ok: true, enforceForEveryone: setting.enabled, verdicts }
}

/** Loads the people by id, then their verdicts. */
export async function loadRightToWorkVerdictsByIds(
  admin: AdminClient,
  employeeIds: string[],
  today: string = getTodayIsoDate(),
): Promise<{ ok: true; enforceForEveryone: boolean; verdicts: Map<string, RightToWorkVerdict>; people: Map<string, RightToWorkPersonRow> } | { ok: false; error: string }> {
  const ids = [...new Set(employeeIds)]
  if (ids.length === 0) return { ok: true, enforceForEveryone: false, verdicts: new Map(), people: new Map() }
  const { data, error } = await admin
    .from('employees')
    .select(RIGHT_TO_WORK_PERSON_COLUMNS)
    .in('employee_id', ids)
  if (error) {
    console.error('[right-to-work] Could not read employees:', { code: error.code, message: error.message })
    return { ok: false, error: 'Could not check right to work records. Please try again.' }
  }
  const people = (data ?? []) as RightToWorkPersonRow[]
  const loaded = await loadRightToWorkVerdicts(admin, people, today)
  if (!loaded.ok) return loaded
  return { ...loaded, people: new Map(people.map((person) => [person.employee_id, person])) }
}
