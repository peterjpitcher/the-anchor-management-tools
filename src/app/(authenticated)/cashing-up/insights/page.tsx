import { getInsightsDataAction, getYearOnYearAction } from '@/app/actions/cashing-up'
import { InsightsClient } from './_components/InsightsClient'
import type { CashupInsightsPeriod } from '@/types/cashing-up'
import { parseCashupYearParam } from '@/lib/cashing-up/search-params'

const CASHUP_INSIGHTS_PERIODS: CashupInsightsPeriod[] = ['30d', '90d', '180d', '365d', '12m']

function parseInsightsPeriod(value?: string): CashupInsightsPeriod | undefined {
  return CASHUP_INSIGHTS_PERIODS.includes(value as CashupInsightsPeriod)
    ? value as CashupInsightsPeriod
    : undefined
}

export default async function CashupInsightsPage({ searchParams }: { searchParams: Promise<{ year?: string; period?: string }> }) {
  const { year: paramYear, period: paramPeriod } = await searchParams
  const selectedYear = parseCashupYearParam(paramYear)
  const selectedPeriod = selectedYear ? undefined : parseInsightsPeriod(paramPeriod) ?? '12m'

  const [res, yearOnYearRes] = await Promise.all([
    getInsightsDataAction(undefined, selectedYear, selectedPeriod),
    getYearOnYearAction(),
  ])

  return (
    <InsightsClient
      initialData={res.data ?? null}
      selectedYear={selectedYear}
      selectedPeriod={selectedPeriod}
      error={res.error}
      yearOnYear={yearOnYearRes.success ? yearOnYearRes.data : null}
      yearOnYearError={yearOnYearRes.success ? undefined : yearOnYearRes.error}
    />
  )
}
