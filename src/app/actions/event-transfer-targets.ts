'use server'

import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { getTodayIsoDate } from '@/lib/dateUtils'

export type EventTransferTargetOption = {
  id: string
  name: string
  date: string
  time: string | null
  event_status: string | null
}

/** The most nights the move dialog lists. Well under Supabase's 1,000-row cap. */
const MAX_TRANSFER_TARGETS = 300

/**
 * The nights a booking can be moved to (BK-028): today's and later events in London, oldest
 * first, leaving out cancelled and draft ones, and the event the booking is on. Read only when
 * the move dialog opens, and only the columns it shows. The move itself checks again, so a
 * night that fills or closes meanwhile is still refused there.
 */
export async function getEventTransferTargets(
  excludeEventId: string,
): Promise<{ data?: EventTransferTargetOption[]; error?: string }> {
  try {
    const canManage = await checkUserPermission('events', 'manage')
    if (!canManage) return { error: 'You do not have permission to move bookings.' }

    const supabase = await createClient()
    const { data, error } = await supabase
      .from('events')
      .select('id, name, date, time, event_status')
      .gte('date', getTodayIsoDate())
      .neq('id', excludeEventId)
      .order('date', { ascending: true })
      .order('time', { ascending: true })
      .order('id', { ascending: true })
      .limit(MAX_TRANSFER_TARGETS)

    if (error) throw error

    const options = ((data ?? []) as EventTransferTargetOption[]).filter(
      (row) => !['cancelled', 'draft'].includes(String(row.event_status ?? '')),
    )
    return { data: options }
  } catch {
    return { error: 'Could not load the other nights. Close this and try again.' }
  }
}
