import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { getTodayIsoDate, formatDate, formatDateFull } from '@/lib/dateUtils'
import {
  getOutstandingTodos,
  EVENT_CHECKLIST_DEFINITIONS,
  EVENT_CHECKLIST_EVENT_SELECT
} from '@/lib/event-checklist'
import { sendEmail } from '@/lib/email/emailService'
import { STAFF } from '@/lib/brand/palette'
import { getAppUrl } from '@/lib/env'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim
} from '@/lib/api/idempotency'

// Its own time limit rather than the 15-second project default (BK-212).
export const maxDuration = 60

const RECIPIENT = process.env.EVENT_CHECKLIST_EMAIL_RECIPIENT || 'peter@orangejelly.co.uk'

type ChecklistEventSummary = {
  eventId: string
  eventName: string
  eventDate: string
  tasks: Array<{
    label: string
    dueDate: string
    dueDateFormatted: string
    status: 'overdue' | 'due_today'
    channel: string
  }>
}

export async function GET(request: Request) {
// ...
  let claimKey: string | null = null
  let claimHash: string | null = null
  let claimHeld = false
  try {
    const auth = authorizeCronRequest(request)
    if (!auth.authorized) {
      return new NextResponse('Unauthorized', { status: 401 })
    }

    const supabase = createAdminClient()
    // ...
    const todayIso = getTodayIsoDate()

    const { data: events, error: eventsError } = await supabase
      .from('events')
      .select(EVENT_CHECKLIST_EVENT_SELECT)
      .gte('date', todayIso)
      .order('date', { ascending: true })

    if (eventsError) {
      console.error('[Checklist Cron] Failed to load events', eventsError)
      return new NextResponse('Failed to load events', { status: 500 })
    }

    if (!events || events.length === 0) {
      return NextResponse.json({ success: true, message: 'No upcoming events' }, { status: 200 })
    }

    const eventIds = events.map(event => event.id)

    const { data: statusRows, error: statusError } = await supabase
      .from('event_checklist_statuses')
      .select('event_id, task_key, completed_at')
      .in('event_id', eventIds)

    if (statusError) {
      console.error('[Checklist Cron] Failed to load statuses', statusError)
      return new NextResponse('Failed to load checklist statuses', { status: 500 })
    }

    const statusMap = new Map<string, { task_key: string; completed_at: string | null }[]>()
    statusRows?.forEach((row) => {
      const existing = statusMap.get(row.event_id) ?? []
      existing.push({ task_key: row.task_key, completed_at: row.completed_at })
      statusMap.set(row.event_id, existing)
    })

    const summaries: ChecklistEventSummary[] = []

    events.forEach((event) => {
      if (!event.date) return
      const statuses = statusMap.get(event.id) ?? []
      const outstanding = getOutstandingTodos(
        {
          id: event.id,
          name: event.name,
          date: event.date,
          marketing_checklist_enabled: event.marketing_checklist_enabled,
          category: event.category
        },
        statuses.map(status => ({
          event_id: event.id,
          task_key: status.task_key,
          completed_at: status.completed_at
        })),
        todayIso
      )
        .filter(item => item.status === 'overdue' || item.status === 'due_today')
        .sort((a, b) => {
          if (a.status !== b.status) {
            if (a.status === 'overdue') return -1
            if (b.status === 'overdue') return 1
          }
          if (a.dueDate === b.dueDate) {
            return a.order - b.order
          }
          return a.dueDate.localeCompare(b.dueDate)
        })

      if (outstanding.length === 0) {
        return
      }

      const summary: ChecklistEventSummary = {
        eventId: event.id,
        eventName: event.name,
        eventDate: event.date,
        tasks: outstanding.map(item => ({
          label: item.label,
          dueDate: item.dueDate,
          dueDateFormatted: item.dueDateFormatted,
          status: item.status as 'overdue' | 'due_today',
          channel: item.channel
        }))
      }

      summaries.push(summary)
    })

    if (summaries.length === 0) {
      return NextResponse.json({ success: true, message: 'No checklist tasks overdue or due today' }, { status: 200 })
    }

    let overdueCount = 0
    let dueTodayCount = 0

    summaries.forEach(summary => {
      summary.tasks.forEach(task => {
        if (task.status === 'overdue') overdueCount += 1
        if (task.status === 'due_today') dueTodayCount += 1
      })
    })

    // Owner, 2 November 2026: "I don't want to receive emails unless there's a problem". A task
    // due today is an ordinary to-do on the checklist page; only a missed one sends this. When it
    // does send, today's tasks are listed with it.
    if (overdueCount === 0) {
      return NextResponse.json({ success: true, message: 'Nothing overdue', dueToday: dueTodayCount }, { status: 200 })
    }

    const todayDisplay = formatDateFull(new Date())
    const subject = `Event checklist reminder: ${todayDisplay}`

    const appUrl = getAppUrl()

    const htmlBody = [`
      <h2 style="font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin-bottom: 16px;">Event checklist reminder</h2>
      <p style="margin: 0 0 12px 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: ${STAFF.text};">
        ${overdueCount} overdue • ${dueTodayCount} due today • ${EVENT_CHECKLIST_DEFINITIONS.length} tasks per event
      </p>
      <p style="margin: 0 0 16px 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: ${STAFF.textMuted};">
        View full checklist: <a href="${appUrl}/events/todo" style="color: ${STAFF.primary};">${appUrl}/events/todo</a>
      </p>
    `]

    summaries
      .sort((a, b) => a.eventDate.localeCompare(b.eventDate))
      .forEach(summary => {
        const eventDateFormatted = formatDateFull(summary.eventDate)
        const taskItems = summary.tasks.map(task => {
          const badgeColor = task.status === 'overdue' ? STAFF.danger : STAFF.warningFg
          const badgeLabel = task.status === 'overdue' ? 'Overdue' : 'Due today'
          const dueCopy = task.status === 'overdue' ? 'since' : 'on'
          return `
            <li style="margin-bottom: 8px;">
              <span style="display: inline-block; min-width: 90px; font-weight: 600; color: ${badgeColor};">${badgeLabel}</span>
              <span style="font-weight: 500; color: ${STAFF.text};">${task.label}</span>
              <span style="color: ${STAFF.textMuted};">: due ${dueCopy} ${task.dueDateFormatted} (${task.channel})</span>
            </li>
          `
        }).join('')

        htmlBody.push(`
          <div style="margin-bottom: 20px;">
            <h3 style="margin: 0 0 4px 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: ${STAFF.text};">${summary.eventName}</h3>
            <p style="margin: 0 0 8px 0; color: ${STAFF.textMuted}; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">Event ${eventDateFormatted}</p>
            <ul style="margin: 0; padding-left: 18px; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: ${STAFF.text};">
              ${taskItems}
            </ul>
          </div>
        `)
      })

    const textBodyLines = [
      `Event checklist reminder`,
      '',
      `${overdueCount} overdue • ${dueTodayCount} due today`,
      `View full checklist: ${appUrl}/events/todo`,
      ''
    ]

    summaries
      .sort((a, b) => a.eventDate.localeCompare(b.eventDate))
      .forEach(summary => {
        textBodyLines.push(`${summary.eventName} (${formatDate(summary.eventDate)})`)
        summary.tasks.forEach(task => {
          const label = task.status === 'overdue' ? 'Overdue' : 'Due today'
          const dueCopy = task.status === 'overdue' ? 'since' : 'on'
          textBodyLines.push(`  - [${label}] ${task.label} • due ${dueCopy} ${task.dueDateFormatted} (${task.channel})`)
        })
        textBodyLines.push('')
      })

    const reminderSignature = summaries
      .map((summary) => {
        const taskFingerprint = summary.tasks
          .map((task) => `${task.status}:${task.label}:${task.dueDate}`)
          .join('|')
        return `${summary.eventId}:${taskFingerprint}`
      })
      .join('||')
    claimKey = `cron:event-checklist-reminder:${todayIso}`
    claimHash = computeIdempotencyRequestHash({
      date: todayIso,
      recipient: RECIPIENT,
      signature: reminderSignature
    })
    const claim = await claimIdempotencyKey(supabase, claimKey, claimHash, 24 * 14)

    if (claim.state === 'conflict') {
      return NextResponse.json(
        { success: false, error: 'Checklist reminder idempotency conflict' },
        { status: 409 }
      )
    }

    if (claim.state === 'in_progress' || claim.state === 'replay') {
      return NextResponse.json(
        { success: true, sent: false, reason: 'already_processed_or_in_progress' },
        { status: 200 }
      )
    }
    claimHeld = true

    const emailResult = await sendEmail({
      to: RECIPIENT,
      subject,
      html: htmlBody.join('\n'),
      text: textBodyLines.join('\n')
    })

    if (!emailResult.success) {
      console.error('[Checklist Cron] Failed to send email', emailResult.error)
      await releaseIdempotencyClaim(supabase, claimKey, claimHash)
      claimHeld = false
      return new NextResponse('Failed to send email', { status: 500 })
    }

    await persistIdempotencyResponse(
      supabase,
      claimKey,
      claimHash,
      {
        state: 'processed',
        date: todayIso,
        sent: true,
        recipient: RECIPIENT,
        overdue: overdueCount,
        dueToday: dueTodayCount,
        events: summaries.length
      },
      24 * 14
    )
    claimHeld = false

    return NextResponse.json({
      success: true,
      sent: true,
      recipient: RECIPIENT,
      overdue: overdueCount,
      dueToday: dueTodayCount,
      events: summaries.length
    })
  } catch (error) {
    try {
      const supabase = createAdminClient()
      if (typeof claimKey === 'string' && typeof claimHash === 'string' && claimHeld) {
        await releaseIdempotencyClaim(supabase, claimKey, claimHash)
      }
    } catch (releaseError) {
      console.error('[Checklist Cron] Failed releasing idempotency claim after error', releaseError)
    }
    console.error('[Checklist Cron] Unexpected error', error)
    return new NextResponse('Internal Server Error', { status: 500 })
  }
}

export async function POST(request: Request) {
  return GET(request)
}
