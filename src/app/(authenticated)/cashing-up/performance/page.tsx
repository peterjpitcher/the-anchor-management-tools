import { redirect } from 'next/navigation'
import { PageLayout } from '@/ds'
import { checkUserPermission } from '@/app/actions/rbac'
import { getTillPerformance } from '@/lib/till/performance'
import { cashingUpLayout } from '../_shared/nav'
import { PerformanceError, PerformanceView } from './_components/PerformanceView'
import { PerformanceRefresher } from './_components/PerformanceRefresher'

export const dynamic = 'force-dynamic'

const SUBTITLE = 'Performance: live takings from the new till'

/**
 * Live takings from the new till (OJ-EPOS): today, the week and month to date against target, and
 * the past 7 and 30 days. Read server to server on every render and again each minute while the
 * page is open. Owner approval, 30 November 2026; the same permission as the rest of Cashing Up.
 */
export default async function CashingUpPerformancePage(): Promise<React.JSX.Element> {
  const canView = await checkUserPermission('cashing_up', 'view')
  if (!canView) redirect('/unauthorized')

  const result = await getTillPerformance()

  return (
    <PageLayout {...cashingUpLayout(SUBTITLE)}>
      <PerformanceRefresher />
      {result.ok ? <PerformanceView view={result.view} /> : <PerformanceError />}
    </PageLayout>
  )
}
