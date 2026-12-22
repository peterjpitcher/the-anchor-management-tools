import { NextResponse } from 'next/server'
import { authorizeCronRequest } from '@/lib/cron-auth'
import { isGraphConfigured, sendInternalReminder } from '@/lib/microsoft-graph'
import { formatInTimeZone } from 'date-fns-tz'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/env'
import { firstWeekdayOfMonth } from '@/lib/oj-projects/billing-pass'
import { currentEmailSuspensionReason, EMAIL_SUSPENSION_SWITCHES } from '@/lib/email/suspension'
import {
  claimIdempotencyKey,
  computeIdempotencyRequestHash,
  persistIdempotencyResponse,
  releaseIdempotencyClaim
} from '@/lib/api/idempotency'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const LONDON_TZ = 'Europe/London'

function toIsoDateUtc(date: Date) {
  return date.toISOString().slice(0, 10)
}

export async function GET(request: Request) {
  const supabase = createAdminClient()
  let claimKey: string | null = null
  let claimHash: string | null = null
  let claimHeld = false
  const authResult = authorizeCronRequest(request)
  if (!authResult.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const now = new Date()
  const londonYear = Number(formatInTimeZone(now, LONDON_TZ, 'yyyy'))
  const londonMonth1 = Number(formatInTimeZone(now, LONDON_TZ, 'MM')) // 1..12
  const londonDay = Number(formatInTimeZone(now, LONDON_TZ, 'dd')) // 01..31

  const todayUtc = new Date(Date.UTC(londonYear, londonMonth1 - 1, londonDay))
  const todayIso = toIsoDateUtc(todayUtc)

  // The billing pass runs on the first WEEKDAY of the month (see
  // @/lib/oj-projects/billing-pass), not on the 1st. The next billing date is
  // this month's first weekday if it has not passed yet, otherwise next
  // month's. The period billed is always the month before the billing date.
  const thisMonthBillingIso = firstWeekdayOfMonth(todayIso) as string
  const billingDateIso = thisMonthBillingIso >= todayIso
    ? thisMonthBillingIso
    : (firstWeekdayOfMonth(toIsoDateUtc(new Date(Date.UTC(londonYear, londonMonth1, 1)))) as string)
  const billingDateUtc = new Date(`${billingDateIso}T00:00:00.000Z`)
  const daysUntilBilling = Math.round((billingDateUtc.getTime() - todayUtc.getTime()) / 86400000)

  const shouldSend = daysUntilBilling === 3 || daysUntilBilling === 1
  if (!shouldSend) {
    return NextResponse.json({
      sent: false,
      days_until_billing: daysUntilBilling,
    })
  }

  const periodStartUtc = new Date(Date.UTC(billingDateUtc.getUTCFullYear(), billingDateUtc.getUTCMonth() - 1, 1))
  const periodEndUtc = new Date(Date.UTC(billingDateUtc.getUTCFullYear(), billingDateUtc.getUTCMonth(), 0))

  const periodStartIso = toIsoDateUtc(periodStartUtc)
  const periodEndIso = toIsoDateUtc(periodEndUtc)
  // Weekday worked out from the date itself, never assumed.
  const billingDateLabel = formatInTimeZone(billingDateUtc, 'UTC', 'EEEE d MMMM yyyy')

  const subject = `OJ Projects: finalise timesheets (billing on ${billingDateLabel})`
  const appUrl = getAppUrl()
  const body = [
    `Reminder to finalise OJ Projects timesheets before automated billing on ${billingDateLabel}.`,
    '',
    `Billing period: ${periodStartIso} to ${periodEndIso}`,
    '',
    `Review and update entries here: ${appUrl}/oj-projects`,
  ].join('\n')

  // This goes straight to Microsoft Graph rather than through sendEmail, so it
  // has to honour the email kill switches itself.
  const suspension = currentEmailSuspensionReason()
  if (suspension) {
    return NextResponse.json({
      sent: false,
      skipped: true,
      reason: 'email_suspended',
      switch: EMAIL_SUSPENSION_SWITCHES[suspension],
      days_until_billing: daysUntilBilling,
      billing_date: billingDateIso,
    })
  }

  if (!isGraphConfigured()) {
    return NextResponse.json({
      sent: false,
      error: 'Email service is not configured',
      days_until_billing: daysUntilBilling,
    })
  }

  try {
    claimKey = `cron:oj-projects-billing-reminder:${billingDateIso}:${daysUntilBilling}`
    claimHash = computeIdempotencyRequestHash({
      billing_date: billingDateIso,
      days_until_billing: daysUntilBilling,
      subject,
      body
    })
    const claim = await claimIdempotencyKey(supabase, claimKey, claimHash, 24 * 30)

    if (claim.state === 'conflict') {
      return NextResponse.json({ sent: false, error: 'Idempotency conflict' }, { status: 409 })
    }
    if (claim.state === 'in_progress' || claim.state === 'replay') {
      return NextResponse.json({
        sent: false,
        skipped: true,
        reason: 'already_processed_or_in_progress',
        days_until_billing: daysUntilBilling,
        billing_date: billingDateIso
      })
    }
    claimHeld = true

    const res = await sendInternalReminder(subject, body)
    if (!res.success) {
      await releaseIdempotencyClaim(supabase, claimKey, claimHash)
      claimHeld = false
      return NextResponse.json({ sent: false, error: 'Failed to send reminder' }, { status: 500 })
    }

    await persistIdempotencyResponse(
      supabase,
      claimKey,
      claimHash,
      {
        state: 'processed',
        sent: true,
        billing_date: billingDateIso,
        days_until_billing: daysUntilBilling
      },
      24 * 30
    )
    claimHeld = false
  } catch (error) {
    console.error('OJ billing reminders cron failed', error)
    if (claimHeld && claimKey && claimHash) {
      try {
        await releaseIdempotencyClaim(supabase, claimKey, claimHash)
      } catch (releaseError) {
        console.error('Failed to release OJ billing reminder idempotency claim', releaseError)
      }
    }
    return NextResponse.json(
      { sent: false, error: 'Failed to send reminder' },
      { status: 500 }
    )
  }

  return NextResponse.json({
    sent: true,
    days_until_billing: daysUntilBilling,
    billing_date: billingDateIso,
    period_start: periodStartIso,
    period_end: periodEndIso,
  })
}
