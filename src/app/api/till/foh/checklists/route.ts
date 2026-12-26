// Today's staff checklists for the till, as the shared FOH login (src/lib/till/foh-route.ts). Only tasks
// whose time has come, as on the Checklists screen, with the reminders the FOH screen would show.
import { NextResponse } from 'next/server'
import { getDueChecklistPrompts, getTodayChecklist } from '@/app/actions/checklists'
import { logger } from '@/lib/logger'
import { checklistRefusal, tillChecklistDay } from '@/lib/till/checklists'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const NOT_ALLOWED = 'Insufficient permissions'

export const GET = tillFoh(async () => {
  try {
    const [day, prompts] = await Promise.all([getTodayChecklist(undefined, { dueOnly: true }), getDueChecklistPrompts()])
    if (day.error === NOT_ALLOWED) return checklistRefusal('The till is not allowed to see the checklists.', 403)
    if (!day.data) throw new Error(day.error ?? 'No checklist came back')
    // The list matters more than its reminder: a reminder that cannot be read is logged, not fatal.
    if (prompts.error) logger.warn('The till checklist reminders could not be read', { metadata: { reason: prompts.error } })
    return NextResponse.json({ success: true, data: tillChecklistDay(day.data, prompts.data ?? []) })
  } catch (error) {
    logger.error('The till checklist could not be loaded', {
      error: error instanceof Error ? error : new Error(String(error)),
    })
    return NextResponse.json({ error: 'The checklists could not be loaded.' }, { status: 500 })
  }
})
