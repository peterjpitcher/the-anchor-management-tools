'use server'

import { revalidatePath } from 'next/cache'
import { checkUserPermission } from '@/app/actions/rbac'
import { getCurrentUser } from '@/lib/audit-helpers'
import { logAuditEvent } from '@/app/actions/audit'
import type { ChecklistTodoItem, EventChecklistItem } from '@/lib/event-checklist'
import type { Event } from '@/types/database'
import { EventChecklistService } from '@/services/event-checklist' // Import the new service

interface ChecklistResponse {
  success: boolean
  error?: string
  items?: EventChecklistItem[]
  event?: Pick<Event, 'id' | 'name' | 'date'>
  enabled?: boolean
}

export async function getEventChecklist(eventId: string): Promise<ChecklistResponse> {
  const hasPermission = await checkUserPermission('events', 'view')
  if (!hasPermission) {
    return { success: false, error: 'Insufficient permissions' }
  }

  // Delegate to service for read logic
  return EventChecklistService.getEventChecklist(eventId);
}

interface ToggleChecklistResult {
  success: boolean
  error?: string
}

export async function toggleEventChecklistTask(
  eventId: string,
  taskKey: string,
  completed: boolean
): Promise<ToggleChecklistResult> {
  const hasPermission = await checkUserPermission('events', 'manage')
  if (!hasPermission) {
    return { success: false, error: 'Insufficient permissions' }
  }

  const result = await EventChecklistService.toggleEventChecklistTask(eventId, taskKey, completed);

  if (result.error) {
    return result;
  }

  const userInfo = await getCurrentUser()
  await logAuditEvent({
    user_id: userInfo.user_id ?? undefined,
    user_email: userInfo.user_email ?? undefined,
    operation_type: completed ? 'complete' : 'reopen',
    resource_type: 'event_checklist_task',
    resource_id: `${eventId}:${taskKey}`,
    operation_status: 'success',
    additional_info: {
      eventId,
      taskKey,
      completed
    }
  })

  revalidatePath('/events')
  revalidatePath(`/events/${eventId}`)

  return { success: true }
}

interface ChecklistTodosResult {
  success: boolean
  error?: string
  items?: ChecklistTodoItem[]
}

export async function getChecklistTodos(): Promise<ChecklistTodosResult> {
  const hasPermission = await checkUserPermission('events', 'view')
  if (!hasPermission) {
    return { success: false, error: 'Insufficient permissions' }
  }

  // Delegate to service for read logic
  return EventChecklistService.getChecklistTodos();
}
