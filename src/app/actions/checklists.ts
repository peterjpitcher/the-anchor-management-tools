'use server'

import { readOnlyRefusal } from '@/lib/handover/readOnly'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { checkUserPermission } from './rbac'
import { logAuditEvent } from './audit'
import { getCurrentUser } from '@/lib/audit-helpers'
import { getOpenSessions } from './timeclock'
import { createAdminClient } from '@/lib/supabase/admin'
import { getChecklistSettings } from '@/lib/checklists/settings'
import { businessDateOf } from '@/lib/checklists/business-day'
import { getPublishedShiftsForDate } from '@/lib/checklists/rota'
import {
  CHECKLIST_UNDO_WINDOW_MS,
  CLOSE_PROMPT_LEAD_MINUTES,
  earliestFutureWindow,
  isDueNow,
} from '@/lib/checklists/window'
import { disambiguatedNames, displayName } from '@/lib/employees/display-name'
import { isCurrentStaff } from '@/lib/employees/current-staff'

// The business date comes from businessDateOf() with the settings row, which honours
// checklist_settings.business_day_start_hour. This file used to compute a plain
// London calendar date, so the staff screen rolled over at midnight while the
// engine still held the night's closing tasks live until 05:00.

export interface ChecklistTaskView {
  id: string
  title: string
  instruction: string | null
  slot: string
  department: string
  requiresValue: boolean
  valueUnit: string | null
  valueMin: number | null
  valueMax: number | null
  dueAt: string
  graceUntil: string
  state: 'pending' | 'done' | 'missed' | 'skipped' | 'not_applicable'
  locked: boolean
  completedByEmployeeId: string | null
  completedByName: string | null
  completedAt: string | null
  wasLate: boolean
  valueRecorded: number | null
  valueBreach: boolean
  notes: string | null
  skipReason: string | null
}

export interface ChecklistGroupView {
  checklistId: string
  checklistName: string
  department: string
  sortOrder: number
  tasks: ChecklistTaskView[]
}

export interface TodayChecklistResult {
  businessDate: string
  /** The configured boundary hour, so the screen can roll itself over on time. */
  businessDayStartHour: number
  moduleEnabled: boolean
  generationStatus: 'complete' | 'running' | 'failed' | 'skipped_closed' | 'none'
  groups: ChecklistGroupView[]
  /**
   * Earliest task window that has not opened yet, as an ISO instant, or null when
   * nothing further is coming today. The screen arms a single timer on this so it
   * refetches the moment its content changes, instead of polling all evening.
   * Always null when `dueOnly` is off, because nothing was withheld.
   */
  nextWindowStart: string | null
  /** How many tasks `dueOnly` withheld, so the screen can say how many are coming. */
  hiddenCount: number
}

export async function getTodayChecklist(
  date?: string,
  opts?: { dueOnly?: boolean },
): Promise<{ data?: TodayChecklistResult; error?: string }> {
  const canView = await checkUserPermission('checklists', 'view')
  if (!canView) return { error: 'Insufficient permissions' }

  // One settings read serves both the module switch and the business date.
  const settings = await getChecklistSettings()
  const businessDate = date ?? businessDateOf(new Date(), settings.businessDayStartHour)
  if (!settings.moduleEnabled) {
    return {
      data: {
        businessDate,
        businessDayStartHour: settings.businessDayStartHour,
        moduleEnabled: false,
        generationStatus: 'none',
        groups: [],
        nextWindowStart: null,
        hiddenCount: 0,
      },
    }
  }

  const db = createAdminClient()

  // The whole business day, always. The staff screen only shows tasks whose window has
  // started (open tasks at open, close tasks close_lead_minutes before close), but that
  // filter is applied below rather than in SQL.
  //
  // It used to be `.lte('window_start', now)` on the query, which made the payload a
  // snapshot of one instant with no way for the client to know when it went stale. A tab
  // last rendered before the closing window opened therefore never showed the closing
  // list at all: nothing left on screen to tick, so nothing ever triggered a refetch.
  // Filtering here instead lets the same pass report the next window and what it withheld.
  //
  // The latest generation run and the day's tasks do not depend on each other, so they
  // are read together.
  const [{ data: runs }, { data: rows, error }] = await Promise.all([
    db
      .from('checklist_generation_runs')
      .select('status, attempt')
      .eq('business_date', businessDate)
      .order('attempt', { ascending: false })
      .limit(1),
    db
      .from('checklist_task_instances')
      .select(
        `id, checklist_id, title_snapshot, instruction_snapshot, slot, department,
       requires_value, value_unit, value_min, value_max, window_start, due_at, grace_until, state,
       locked_at, completed_by_employee_id, completed_at, was_late, value_recorded,
       value_breach, notes, skip_reason,
       checklists!inner(name, sort_order),
       employees:completed_by_employee_id(first_name, last_name, preferred_name)`,
      )
      .eq('business_date', businessDate)
      .order('due_at', { ascending: true }),
  ])
  const generationStatus = (runs?.[0]?.status as TodayChecklistResult['generationStatus']) ?? 'none'
  if (error) return { error: error.message }

  // One `now` for both the filter and the next-window calculation, so they cannot
  // disagree about which tasks are due.
  const now = new Date()
  const withheld: string[] = []

  const groupMap = new Map<string, ChecklistGroupView>()
  for (const row of (rows ?? []) as Record<string, unknown>[]) {
    const windowStart = row.window_start as string | null
    if (opts?.dueOnly && !isDueNow(windowStart, now)) {
      withheld.push(windowStart ?? '')
      continue
    }
    const checklist = row.checklists as { name: string; sort_order: number } | null
    const emp = row.employees as {
      first_name: string | null
      last_name: string | null
      preferred_name: string | null
    } | null
    const checklistId = row.checklist_id as string
    if (!groupMap.has(checklistId)) {
      groupMap.set(checklistId, {
        checklistId,
        checklistName: checklist?.name ?? 'Checklist',
        department: row.department as string,
        sortOrder: checklist?.sort_order ?? 0,
        tasks: [],
      })
    }
    groupMap.get(checklistId)!.tasks.push({
      id: row.id as string,
      title: row.title_snapshot as string,
      instruction: (row.instruction_snapshot as string | null) ?? null,
      slot: row.slot as string,
      department: row.department as string,
      requiresValue: row.requires_value as boolean,
      valueUnit: (row.value_unit as string | null) ?? null,
      valueMin: (row.value_min as number | null) ?? null,
      valueMax: (row.value_max as number | null) ?? null,
      dueAt: row.due_at as string,
      graceUntil: row.grace_until as string,
      state: row.state as ChecklistTaskView['state'],
      locked: row.locked_at != null,
      completedByEmployeeId: (row.completed_by_employee_id as string | null) ?? null,
      // The staff checklist screen is internal, so it shows the name the team uses.
      // The '' fallback keeps the old behaviour: a joined row with no names at all
      // stays null rather than becoming the word "Unknown".
      completedByName: emp ? displayName(emp, '') || null : null,
      completedAt: (row.completed_at as string | null) ?? null,
      wasLate: row.was_late as boolean,
      valueRecorded: (row.value_recorded as number | null) ?? null,
      valueBreach: row.value_breach as boolean,
      notes: (row.notes as string | null) ?? null,
      skipReason: (row.skip_reason as string | null) ?? null,
    })
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => a.sortOrder - b.sortOrder)
  return {
    data: {
      businessDate,
      businessDayStartHour: settings.businessDayStartHour,
      moduleEnabled: true,
      generationStatus,
      groups,
      nextWindowStart: earliestFutureWindow(withheld, now),
      hiddenCount: withheld.length,
    },
  }
}

// Not exported: a 'use server' module may only export async functions.
const TICK_IDS = z.object({
  instanceId: z.string().uuid('Task not found'),
  employeeId: z.string().uuid('Choose who did this task'),
})
const COMPLETE_INPUT = TICK_IDS.extend({
  value: z.number({ invalid_type_error: 'Enter the reading as a number' }).finite('Enter the reading as a number').nullable().optional(),
  notes: z.string().max(1000, 'Notes are too long (maximum 1,000 characters)').nullable().optional(),
})

function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Invalid input'
}

/**
 * The person a tick is recorded against must still work here: Active, or on notice up to their
 * last working day (isCurrentStaff, the rule every staff path uses). The id comes from the
 * screen, so it is checked rather than trusted.
 */
async function lookupCurrentEmployee(
  db: ReturnType<typeof createAdminClient>,
  employeeId: string,
): Promise<{ ok: true } | { error: string }> {
  const { data, error } = await db
    .from('employees')
    .select('employee_id, status, employment_end_date')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) return { error: 'Could not check the staff member. Try again.' }
  if (!data) return { error: 'Staff member not found.' }
  if (!isCurrentStaff(data as { status: string | null; employment_end_date: string | null })) {
    return { error: 'Choose a current staff member.' }
  }
  return { ok: true }
}

export async function completeChecklistInstance(input: {
  instanceId: string
  employeeId: string
  value?: number | null
  notes?: string | null
}): Promise<{ success?: boolean; error?: string; breach?: boolean; alreadyDone?: boolean }> {
  const refusal = readOnlyRefusal('checklists')
  if (refusal) return { error: refusal }
  const canView = await checkUserPermission('checklists', 'view')
  if (!canView) return { error: 'Insufficient permissions' }

  const parsed = COMPLETE_INPUT.safeParse(input)
  if (!parsed.success) return { error: firstIssue(parsed.error) }
  input = parsed.data

  const db = createAdminClient()
  const employee = await lookupCurrentEmployee(db, input.employeeId)
  if ('error' in employee) return { error: employee.error }

  const { data: inst, error: fetchErr } = await db
    .from('checklist_task_instances')
    .select(
      'id, state, locked_at, grace_until, requires_value, value_min, value_max',
    )
    .eq('id', input.instanceId)
    .maybeSingle()
  if (fetchErr) return { error: fetchErr.message }
  if (!inst) return { error: 'Task not found' }
  if (inst.locked_at) return { error: 'This checklist is locked and can no longer be changed' }
  if (inst.state !== 'pending') return { alreadyDone: true, error: 'Already completed by someone else' }

  if (inst.requires_value && (input.value === undefined || input.value === null)) {
    return { error: 'A reading is required for this task' }
  }

  const now = new Date()
  const wasLate = now.getTime() > new Date(inst.grace_until as string).getTime()
  let breach = false
  if (inst.requires_value && input.value != null) {
    const min = inst.value_min as number | null
    const max = inst.value_max as number | null
    breach = (min != null && input.value < min) || (max != null && input.value > max)
  }

  const { data: updated, error: updErr } = await db
    .from('checklist_task_instances')
    .update({
      state: 'done',
      completed_by_employee_id: input.employeeId,
      completed_at: now.toISOString(),
      was_late: wasLate,
      value_recorded: inst.requires_value ? input.value ?? null : null,
      value_breach: breach,
      notes: input.notes ?? null,
      updated_at: now.toISOString(),
    })
    .eq('id', input.instanceId)
    .eq('state', 'pending')
    .is('locked_at', null)
    .select('id')
    .maybeSingle()
  if (updErr) return { error: updErr.message }
  if (!updated) return { alreadyDone: true, error: 'Already completed by someone else' }

  const { user_id, user_email } = await getCurrentUser()
  await logAuditEvent({
    user_id: user_id ?? undefined,
    user_email: user_email ?? undefined,
    operation_type: 'update',
    resource_type: 'checklist_instance',
    resource_id: input.instanceId,
    operation_status: 'success',
    additional_info: { completed_by_employee_id: input.employeeId, breach },
  })

  // An out-of-range reading is recorded on the instance above (value_recorded, value_breach,
  // who and when). It is no longer emailed to managers: the checklists section of the weekly
  // insights report and the Problems page list every out-of-range reading from these rows, and
  // staff are told on screen who to tell. undoChecklistInstance refuses to reset a breach, so
  // this row stays the manager's record of it.

  revalidatePath('/checklists')
  return { success: true, breach }
}

/**
 * Marks a task as deliberately not done, with a reason.
 *
 * Without this the only honest options were to tick something that did not
 * happen or leave it to expire into `missed`, which reads as forgotten rather
 * than decided. `skipped` already existed as a state with a `skip_reason`
 * column; this is the first thing to write to it from the floor.
 *
 * The reason is mandatory: a skip with no explanation tells a manager reviewing
 * the week nothing they did not already know.
 */
export async function skipChecklistInstance(input: {
  instanceId: string
  employeeId: string
  reason: string
}): Promise<{ success?: boolean; error?: string; alreadyResolved?: boolean }> {
  const refusal = readOnlyRefusal('checklists')
  if (refusal) return { error: refusal }
  const canView = await checkUserPermission('checklists', 'view')
  if (!canView) return { error: 'Insufficient permissions' }

  const ids = TICK_IDS.safeParse(input)
  if (!ids.success) return { error: firstIssue(ids.error) }

  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason) return { error: 'Give a reason so the manager knows what happened' }
  if (reason.length > 500) return { error: 'Reason is too long (maximum 500 characters)' }

  const db = createAdminClient()
  const employee = await lookupCurrentEmployee(db, ids.data.employeeId)
  if ('error' in employee) return { error: employee.error }

  const { data: inst, error: fetchErr } = await db
    .from('checklist_task_instances')
    .select('id, state, locked_at, grace_until')
    .eq('id', input.instanceId)
    .maybeSingle()
  if (fetchErr) return { error: fetchErr.message }
  if (!inst) return { error: 'Task not found' }
  if (inst.locked_at) return { error: 'This checklist is locked and can no longer be changed' }
  if (inst.state !== 'pending') return { alreadyResolved: true, error: 'Already handled by someone else' }

  const now = new Date()
  const wasLate = now.getTime() > new Date(inst.grace_until as string).getTime()

  const { data: updated, error: updErr } = await db
    .from('checklist_task_instances')
    .update({
      state: 'skipped',
      completed_by_employee_id: input.employeeId,
      completed_at: now.toISOString(),
      was_late: wasLate,
      skip_reason: reason,
      updated_at: now.toISOString(),
    })
    .eq('id', input.instanceId)
    .eq('state', 'pending')
    .is('locked_at', null)
    .select('id')
    .maybeSingle()
  if (updErr) return { error: updErr.message }
  if (!updated) return { alreadyResolved: true, error: 'Already handled by someone else' }

  const { user_id, user_email } = await getCurrentUser()
  await logAuditEvent({
    user_id: user_id ?? undefined,
    user_email: user_email ?? undefined,
    operation_type: 'update',
    resource_type: 'checklist_instance',
    resource_id: input.instanceId,
    operation_status: 'success',
    additional_info: { skipped_by_employee_id: input.employeeId, reason },
  })

  revalidatePath('/checklists')
  return { success: true }
}

// Not exported: a 'use server' module may only export async functions.
const BREACH_UNDO_REFUSED =
  'An out-of-range reading cannot be undone. Tell a manager so they can check it.'

/**
 * Lets the person who ticked a task reset it to pending within 15 minutes.
 *
 * An out-of-range reading is never reset. The instance row is the only record a manager
 * sees of it (the weekly insights report and the Problems page read `value_breach` from
 * these rows; the email that once went out at completion no longer exists), so undoing it
 * and re-entering an in-range value would erase the breach. The guard sits in the update
 * itself so a breach can never be cleared, whatever the screen showed.
 */
export async function undoChecklistInstance(input: {
  instanceId: string
  employeeId: string
}): Promise<{ success?: boolean; error?: string }> {
  const refusal = readOnlyRefusal('checklists')
  if (refusal) return { error: refusal }
  const canView = await checkUserPermission('checklists', 'view')
  if (!canView) return { error: 'Insufficient permissions' }

  // No current-staff check here: the update only matches a tick this same employee made in the
  // last 15 minutes, which already passed it.
  const ids = TICK_IDS.safeParse(input)
  if (!ids.success) return { error: firstIssue(ids.error) }

  const db = createAdminClient()
  const cutoff = new Date(Date.now() - CHECKLIST_UNDO_WINDOW_MS).toISOString()
  const { data: updated, error } = await db
    .from('checklist_task_instances')
    .update({
      state: 'pending',
      completed_by_employee_id: null,
      completed_at: null,
      was_late: false,
      value_recorded: null,
      value_breach: false,
      notes: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.instanceId)
    .eq('state', 'done')
    .eq('completed_by_employee_id', input.employeeId)
    .eq('value_breach', false)
    .is('locked_at', null)
    .gte('completed_at', cutoff)
    .select('id')
    .maybeSingle()
  if (error) return { error: error.message }
  if (!updated) {
    // Say why when the reason is the breach, so nobody tries again thinking it was the clock.
    const { data: current } = await db
      .from('checklist_task_instances')
      .select('value_breach')
      .eq('id', input.instanceId)
      .maybeSingle()
    if (current?.value_breach) return { error: BREACH_UNDO_REFUSED }
    return { error: 'Too late to undo, or this was not your tick' }
  }
  revalidatePath('/checklists')
  return { success: true }
}

export interface DuePrompt {
  id: string
  title: string
  slot: string
  dueAt: string
}

// Mid-shift prompts (spec 9.2): pending tasks whose window has opened, for today, but only
// when prompts_enabled. Returns [] when the flag is off so the FOH prompt component stays
// silent.
//
// Excludes `open` and `anytime` (those live on the dedicated screen and have no moment worth
// interrupting service for). `close` IS included, but on its own shorter lead: the closing
// tasks become visible and tickable an hour before close (close_lead_minutes), and the
// pop-up starts nudging at CLOSE_PROMPT_LEAD_MINUTES. Before this, closing was the one thing
// nothing in the product ever chased, which is how whole closing lists went unticked.
export async function getDueChecklistPrompts(): Promise<{ data?: DuePrompt[]; error?: string }> {
  const canView = await checkUserPermission('checklists', 'view')
  if (!canView) return { error: 'Insufficient permissions' }

  const settings = await getChecklistSettings()
  if (!settings.moduleEnabled || !settings.promptsEnabled) return { data: [] }

  const db = createAdminClient()
  const now = new Date()
  // Derived from the settings row already read above, rather than reading it a second time.
  const businessDate = businessDateOf(now, settings.businessDayStartHour)
  const { data, error } = await db
    .from('checklist_task_instances')
    .select('id, title_snapshot, slot, due_at, window_start')
    .eq('business_date', businessDate)
    .eq('state', 'pending')
    .is('locked_at', null)
    .not('slot', 'in', '(open,anytime)')
    .lte('window_start', now.toISOString())
    .order('due_at', { ascending: true })
  if (error) return { error: error.message }

  const closePromptFrom = CLOSE_PROMPT_LEAD_MINUTES * 60 * 1000

  return {
    data: (data ?? [])
      .filter((r) => {
        if (r.slot !== 'close') return true
        // Hold the closing pop-up back until CLOSE_PROMPT_LEAD_MINUTES before close, even
        // though the window opened an hour out. An unparseable due_at prompts rather than
        // going silent: a noisy nudge beats a missed closedown.
        const dueAt = Date.parse(r.due_at as string)
        if (!Number.isFinite(dueAt)) return true
        return now.getTime() >= dueAt - closePromptFrom
      })
      .map((r) => ({
        id: r.id as string,
        title: r.title_snapshot as string,
        slot: r.slot as string,
        dueAt: r.due_at as string,
      })),
  }
}

export interface AttributionCandidate {
  employeeId: string
  name: string
  clockedIn: boolean
  clockedInAt: string | null
  rostered: boolean
}

export async function getAttributionCandidates(input: {
  date: string
  department: string
}): Promise<{ data?: AttributionCandidate[]; error?: string }> {
  const canView = await checkUserPermission('checklists', 'view')
  if (!canView) return { error: 'Insufficient permissions' }

  const db = createAdminClient()
  // The staff list, the open clock-in sessions and the published rota are independent reads.
  const [{ data: employees, error }, open, shifts] = await Promise.all([
    db
      .from('employees')
      .select('employee_id, first_name, last_name, preferred_name, status, employment_end_date')
      .in('status', ['Active', 'Started Separation']),
    getOpenSessions(),
    getPublishedShiftsForDate(input.date),
  ])
  if (error) return { error: error.message }
  // Judged on the checklist's own business date, not the clock: someone on notice can still be
  // named on their last working day's checks after midnight, and on nothing after it.
  const current = (employees ?? []).filter((employee) => isCurrentStaff(employee, input.date))

  const clockedInAtByEmployeeId = new Map(
    open.success
      ? open.data.map((session) => [session.employee_id as string, session.clock_in_at as string])
      : [],
  )

  const rosteredIds = new Set(
    shifts.filter((s) => s.department === input.department && s.employeeId).map((s) => s.employeeId as string),
  )

  // "Who are you?" on the floor: staff pick themselves out of this list, so it has
  // to read as the name they are called by. Surnames are added only where two
  // people would otherwise read identically, because most staff will have no
  // preferred name set and would then both show as their shared first name.
  // Picking the wrong Jacob puts the wrong name against a food-safety check.
  const candidates: AttributionCandidate[] = disambiguatedNames(current).map(
    ({ employee: e, name }) => ({
      employeeId: e.employee_id as string,
      name,
      clockedIn: clockedInAtByEmployeeId.has(e.employee_id as string),
      clockedInAt: clockedInAtByEmployeeId.get(e.employee_id as string) ?? null,
      rostered: rosteredIds.has(e.employee_id as string),
    }),
  )

  // Clocked-in first, then rostered, then the rest, each alphabetical.
  candidates.sort((a, b) => {
    const rank = (c: AttributionCandidate) => (c.clockedIn ? 0 : c.rostered ? 1 : 2)
    return rank(a) - rank(b) || a.name.localeCompare(b.name)
  })
  return { data: candidates }
}
