import { formatDate, getTodayIsoDate } from '@/lib/dateUtils'
import { Event } from '@/types/database'

type EventChecklistCategory = { default_marketing_checklist_enabled?: boolean | null }

export interface EventChecklistSwitches {
  /** The event's own setting. Null or missing means: use the category's. */
  marketing_checklist_enabled?: boolean | null
  category?: EventChecklistCategory | EventChecklistCategory[] | null
}

type EventWithDate = Pick<Event, 'id' | 'name' | 'date'> & EventChecklistSwitches

/**
 * What every checklist read selects from `events`. Leaving a switch out would make an opted-out
 * event look opted in, so select through this rather than listing columns.
 */
export const EVENT_CHECKLIST_EVENT_SELECT =
  'id, name, date, marketing_checklist_enabled, category:event_categories(default_marketing_checklist_enabled)'

/** The event's own setting wins, then its category's, then on. */
export function isEventChecklistEnabled(event: EventChecklistSwitches): boolean {
  const category = Array.isArray(event.category) ? event.category[0] : event.category
  return event.marketing_checklist_enabled ?? category?.default_marketing_checklist_enabled ?? true
}

export interface EventChecklistDefinition {
  key: string
  label: string
  offsetDays: number
  channel: string
  required: boolean
  order: number
}

export interface EventChecklistStatusRecord {
  event_id: string
  task_key: string
  completed_at: string | null
}

export interface EventChecklistItem extends EventChecklistDefinition {
  eventId: string
  dueDate: string
  dueDateFormatted: string
  completed: boolean
  completedAt: string | null
  status: 'completed' | 'due_today' | 'overdue' | 'upcoming'
}

const EVENT_LAUNCH_OFFSET_DAYS = -56

// Printed materials are not a task: the artwork is printed once it is uploaded to the event
// (owner decision, 16 November 2026). Old `design_table_talkers` rows are ignored.
export const EVENT_CHECKLIST_DEFINITIONS: EventChecklistDefinition[] = [
  { key: 'write_event_brief', label: 'Update All Event Details and Publish', offsetDays: EVENT_LAUNCH_OFFSET_DAYS, channel: 'Admin', required: true, order: 0 },
  { key: 'create_facebook_event', label: 'Create Facebook Event', offsetDays: EVENT_LAUNCH_OFFSET_DAYS, channel: 'Facebook', required: true, order: 1 },
  { key: 'add_google_business_post', label: 'Add GBP Event Post', offsetDays: EVENT_LAUNCH_OFFSET_DAYS, channel: 'Google', required: true, order: 2 },
  { key: 'schedule_social_content', label: 'Schedule Social Posts', offsetDays: EVENT_LAUNCH_OFFSET_DAYS, channel: 'FB/IG', required: true, order: 3 },
  { key: 'schedule_event_email', label: 'Schedule Event Email', offsetDays: EVENT_LAUNCH_OFFSET_DAYS, channel: 'Email', required: true, order: 4 },
  { key: 'schedule_stories', label: 'Scheduled Stories', offsetDays: EVENT_LAUNCH_OFFSET_DAYS, channel: 'FB/IG', required: true, order: 5 },
  { key: 'send_whatsapp_reminder', label: 'WhatsApp Reminder (3 Days Before)', offsetDays: -3, channel: 'WhatsApp', required: true, order: 6 }
]

const EVENT_CHECKLIST_TOTAL_TASKS = EVENT_CHECKLIST_DEFINITIONS.length
const EVENT_CHECKLIST_TASK_KEYS = new Set(EVENT_CHECKLIST_DEFINITIONS.map(task => task.key))

function addDays(dateString: string, offsetDays: number): string {
  const date = new Date(`${dateString}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + offsetDays)
  return date.toISOString().split('T')[0]
}

export function buildEventChecklist(
  event: EventWithDate,
  statuses: EventChecklistStatusRecord[] = [],
  todayIso: string = getTodayIsoDate()
): EventChecklistItem[] {
  // Opted out: no tasks, so nothing is ever due, overdue, counted or emailed.
  if (!isEventChecklistEnabled(event)) return []

  const statusMap = new Map<string, EventChecklistStatusRecord>()
  statuses.forEach((status) => {
    if (status.task_key) {
      statusMap.set(status.task_key, status)
    }
  })

  return EVENT_CHECKLIST_DEFINITIONS.map((definition) => {
    const dueDate = addDays(event.date, definition.offsetDays)
    const statusRecord = statusMap.get(definition.key)
    const completed = Boolean(statusRecord?.completed_at)
    const completedAt = statusRecord?.completed_at ?? null

    let status: EventChecklistItem['status']
    if (completed) {
      status = 'completed'
    } else if (dueDate < todayIso) {
      status = 'overdue'
    } else if (dueDate === todayIso) {
      status = 'due_today'
    } else {
      status = 'upcoming'
    }

    return {
      ...definition,
      eventId: event.id,
      dueDate,
      dueDateFormatted: formatDate(dueDate),
      completed,
      completedAt,
      status
    }
  })
}

export interface ChecklistTodoItem extends EventChecklistItem {
  eventName: string
  eventDate: string
}

export function getOutstandingTodos(
  event: EventWithDate,
  statuses: EventChecklistStatusRecord[] = [],
  todayIso: string = getTodayIsoDate()
): ChecklistTodoItem[] {
  return buildEventChecklist(event, statuses, todayIso)
    .filter(item => !item.completed)
    .map(item => ({
      ...item,
      eventName: event.name,
      eventDate: event.date
    }))
}

function calculateChecklistProgress(
  statuses: EventChecklistStatusRecord[] = []
): { completed: number; total: number } {
  const completed = statuses.filter(
    (status) => EVENT_CHECKLIST_TASK_KEYS.has(status.task_key) && Boolean(status.completed_at)
  ).length
  return {
    completed,
    total: EVENT_CHECKLIST_TOTAL_TASKS
  }
}
