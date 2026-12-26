// The till marks a checklist task as not done, with the reason, for the person signed in to the till.
import { NextResponse } from 'next/server'
import { skipChecklistInstance } from '@/app/actions/checklists'
import { checklistBody, checklistRefusal } from '@/lib/till/checklists'
import { tillFoh } from '@/lib/till/foh-route'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export const POST = tillFoh(async (request) => {
  const body = await checklistBody(request)
  if (!body) return checklistRefusal('Invalid JSON body', 400)
  // The action checks every field itself, so what the till sent is passed on as it came.
  const done = await skipChecklistInstance({
    instanceId: body.taskId as string,
    employeeId: body.employeeId as string,
    reason: body.reason as string,
  })
  if (!done.success) return checklistRefusal(done.error ?? 'That could not be saved.')
  return NextResponse.json({ success: true, data: { out_of_range: false } })
})
