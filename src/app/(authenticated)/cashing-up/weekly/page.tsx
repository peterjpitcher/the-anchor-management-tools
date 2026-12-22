import { createClient } from '@/lib/supabase/server'
import { getWeeklyDataAction } from '@/app/actions/cashing-up'
import { getTodayIsoDate, isValidIsoDate } from '@/lib/dateUtils'
import { getDefaultSiteId } from '@/lib/cashing-up/default-site'
import { WeeklyClient } from './_components/WeeklyClient'

export default async function WeeklyCashupPage({ searchParams }: { searchParams: Promise<{ week?: string }> }) {
  const { week: paramWeek } = await searchParams
  const supabase = await createClient()
  const siteId = await getDefaultSiteId(supabase)

  // Default to this week's Monday
  const todayIso = getTodayIsoDate()
  const todayDate = new Date(todayIso + 'T12:00:00')
  const dayOfWeek = todayDate.getDay()
  const diffToMon = todayDate.getDate() - dayOfWeek + (dayOfWeek === 0 ? -6 : 1)
  todayDate.setDate(diffToMon)
  const defaultWeek = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`

  const weekStart = paramWeek && isValidIsoDate(paramWeek) ? paramWeek : defaultWeek

  let weeklyData: unknown[] = []
  let loadError: string | undefined
  if (siteId) {
    const res = await getWeeklyDataAction(siteId, weekStart)
    if (res.data) weeklyData = res.data
    // A failed read is shown as a failure, never as a week with no takings.
    else if (res.error) loadError = res.error
  }

  return (
    <WeeklyClient
      siteId={siteId || ''}
      weekStart={weekStart}
      initialData={weeklyData}
      initialError={loadError}
    />
  )
}
