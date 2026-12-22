import { createClient } from '@/lib/supabase/server'
import { getDailySummaryAction } from '@/app/actions/daily-summary'
import { getDailyTargetAction } from '@/app/actions/cashing-up'
import { getWeeklyDataAction } from '@/app/actions/cashing-up'
import { getMissingCashupDatesAction } from '@/app/actions/missing-cashups'
import { CashingUpService } from '@/services/cashing-up.service'
import { getTodayIsoDate, isValidIsoDate } from '@/lib/dateUtils'
import { getDefaultSite } from '@/lib/cashing-up/default-site'
import { getErrorMessage } from '@/lib/errors'
import { Alert, PageLayout } from '@/ds'
import { CASHING_UP_DAILY_SUBTITLE, cashingUpLayout } from '../_shared/nav'
import { DailyClient } from './_components/DailyClient'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default async function DailyCashupPage(props: { searchParams: Promise<{ date?: string; siteId?: string; edit?: string }> }) {
  const searchParams = await props.searchParams

  const supabase = await createClient()
  const site = await getDefaultSite(supabase)
  const requestedSiteId = searchParams.siteId && UUID_PATTERN.test(searchParams.siteId) ? searchParams.siteId : undefined
  const siteId = requestedSiteId || site?.id
  const siteName = site?.name || 'Default Site'

  const layoutProps = cashingUpLayout(CASHING_UP_DAILY_SUBTITLE)

  if (!siteId) {
    return (
      <PageLayout {...layoutProps}>
        <Alert tone="danger" title="No site configured">
          Please configure a site in the database.
        </Alert>
      </PageLayout>
    )
  }

  const todayIso = getTodayIsoDate()
  // A date that is not a real YYYY-MM-DD falls back to today rather than reaching the queries.
  const sessionDate = searchParams.date && isValidIsoDate(searchParams.date) ? searchParams.date : todayIso
  const initialEditMode = searchParams.edit === '1' || searchParams.edit === 'true'

  // Calculate week start (Monday)
  const dateObj = new Date(sessionDate + 'T12:00:00')
  const dayOfWeek = dateObj.getDay()
  const diffToMon = dateObj.getDate() - dayOfWeek + (dayOfWeek === 0 ? -6 : 1)
  dateObj.setDate(diffToMon)
  const weekStart = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`

  // The missing-dates check scans a year of trading days. It is not awaited here: the promise
  // streams to the client, which shows the alert when it lands, so the form is not held up.
  const missingDatesPromise: Promise<string[]> = getMissingCashupDatesAction(siteId)
    .then(res => (res.success && res.dates ? res.dates : []))
    .catch(() => [])

  const [summaryRes, targetRes, weeklyRes, existingSessionRes] = await Promise.all([
    getDailySummaryAction(sessionDate),
    getDailyTargetAction(siteId, sessionDate),
    getWeeklyDataAction(siteId, weekStart),
    CashingUpService.getSessionByDateAndSite(supabase, siteId, sessionDate)
      .then(data => ({ data, error: null }))
      .catch((error: unknown) => ({ data: null, error: getErrorMessage(error) })),
  ])

  if (existingSessionRes.error) {
    return (
      <PageLayout {...layoutProps}>
        <Alert tone="danger" title="Unable to load the existing cash-up">
          {existingSessionRes.error}. Please refresh and try again.
        </Alert>
      </PageLayout>
    )
  }

  const existingSession = existingSessionRes.data
  const targetAmount = typeof targetRes.data === 'number' ? targetRes.data : 0

  return (
    <DailyClient
      siteId={siteId}
      siteName={siteName}
      sessionDate={sessionDate}
      dailySummary={summaryRes.success ? summaryRes.summary ?? null : null}
      dailyTarget={targetAmount}
      weeklyData={weeklyRes.data ?? []}
      weeklyError={weeklyRes.data ? undefined : weeklyRes.error ?? 'The week could not be loaded'}
      existingSession={existingSession ? JSON.parse(JSON.stringify(existingSession)) : null}
      missingDates={missingDatesPromise}
      initialEditMode={initialEditMode}
    />
  )
}
