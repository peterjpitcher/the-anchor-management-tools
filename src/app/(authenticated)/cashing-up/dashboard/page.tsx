import { createClient } from '@/lib/supabase/server'
import { getDashboardDataAction, getWeeklyProgressAction } from '@/app/actions/cashing-up'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { getDefaultSite } from '@/lib/cashing-up/default-site'
import { parseCashupYearParam } from '@/lib/cashing-up/search-params'
import { DashboardClient } from './_components/DashboardClient'

interface PageProps {
  searchParams: Promise<{ year?: string; compareYear?: string }>
}

export default async function CashupDashboardPage({ searchParams }: PageProps) {
  const params = await searchParams
  const supabase = await createClient()
  const site = await getDefaultSite(supabase)
  const siteId = site?.id
  // Sessions are filtered to this one site, so it is the only name the dashboard can show.
  // Passed down so each dashboard call (selected and comparison year) does not re-read sites.
  const sites = site ? [{ id: site.id, name: site.name }] : []

  const todayIso = getTodayIsoDate()
  const currentYear = Number(todayIso.slice(0, 4))
  const selectedYear = parseCashupYearParam(params.year) ?? currentYear
  const compareYear = parseCashupYearParam(params.compareYear)

  const fromDate = `${selectedYear}-01-01`
  const toDate = `${selectedYear}-12-31`

  const fetches: Promise<any>[] = [
    getDashboardDataAction(siteId, fromDate, toDate, sites),
    siteId ? getWeeklyProgressAction(siteId, todayIso) : Promise.resolve({ success: false, data: null }),
  ]

  if (compareYear) {
    const isCurrentYear = selectedYear === currentYear
    const compFrom = `${compareYear}-01-01`
    const compTo = isCurrentYear
      ? `${compareYear}${todayIso.slice(4)}`
      : `${compareYear}-12-31`
    fetches.push(getDashboardDataAction(siteId, compFrom, compTo, sites))
  }

  const [dashRes, progressRes, compRes] = await Promise.all(fetches)

  return (
    <DashboardClient
      dashboardData={dashRes.data ?? null}
      comparisonData={compRes?.data ?? null}
      weeklyProgress={progressRes.data ?? null}
      selectedYear={selectedYear}
      compareYear={compareYear}
      error={dashRes.error}
    />
  )
}
