import { NextResponse } from 'next/server'
import type { ChecklistTaskView, DuePrompt, TodayChecklistResult } from '@/app/actions/checklists'
import { CHECKLIST_UNDO_WINDOW_MS } from '@/lib/checklists/window'

/**
 * Today's staff checklists for the till (owner, 26 December 2026). The till is a window onto the same
 * tasks the Checklists screen shows: set-up, scores and reports stay here. Shapes only; the reads and
 * writes are the Checklists screen's own actions.
 */

const STATUS = { complete: 'ready', running: 'not_ready', none: 'not_ready', failed: 'failed', skipped_closed: 'closed_today' } as const

function undoUntil(task: ChecklistTaskView): string | null {
  // The same rule undoChecklistInstance enforces: a tick, not locked, never an out-of-range reading.
  if (task.state !== 'done' || task.locked || task.valueBreach || !task.completedAt) return null
  return new Date(new Date(task.completedAt).getTime() + CHECKLIST_UNDO_WINDOW_MS).toISOString()
}

function tillTask(task: ChecklistTaskView) {
  return {
    id: task.id,
    title: task.title,
    instruction: task.instruction,
    state: task.state,
    locked: task.locked,
    done_by_id: task.completedByEmployeeId,
    done_by: task.completedByName,
    done_at: task.completedAt,
    undo_until: undoUntil(task),
    notes: task.notes,
    skip_reason: task.skipReason,
    reading: task.requiresValue
      ? {
          unit: task.valueUnit,
          min: task.valueMin,
          max: task.valueMax,
          recorded: task.valueRecorded,
          out_of_range: task.valueBreach,
        }
      : null,
  }
}

export function tillChecklistDay(day: TodayChecklistResult, reminders: DuePrompt[]) {
  return {
    business_date: day.businessDate,
    status: day.moduleEnabled ? STATUS[day.generationStatus] : 'off',
    // What opens later today, so the till can say more is coming rather than "all done".
    later: { count: day.hiddenCount, next_opens_at: day.nextWindowStart },
    lists: day.groups.map((group) => ({
      id: group.checklistId,
      name: group.checklistName,
      tasks: group.tasks.map(tillTask),
    })),
    reminders: reminders.map((prompt) => ({ id: prompt.id, title: prompt.title, closing: prompt.slot === 'close' })),
  }
}

/** A refused tick, in the words the Checklists screen would show. */
export function checklistRefusal(error: string, status = 409): NextResponse {
  return NextResponse.json({ error }, { status })
}

/** The JSON body as an object, or null when it is not one. */
export async function checklistBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json()
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}
