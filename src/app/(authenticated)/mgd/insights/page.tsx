import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getMgdInsights } from '@/app/actions/mgd'
import { Alert, PageLayout } from '@/ds'
import { MGD_INSIGHTS_LAYOUT } from '../_shared/nav'
import { MgdInsightsClient } from './_components/MgdInsightsClient'

export default async function MgdInsightsPage(): Promise<React.ReactElement> {
  const canView = await checkUserPermission('mgd', 'view')
  if (!canView) redirect('/unauthorized')

  // One read: the result carries the bars for every period, so switching period reads nothing.
  const result = await getMgdInsights('quarterly')

  if ('error' in result || !result.data) {
    return (
      <PageLayout {...MGD_INSIGHTS_LAYOUT}>
        <Alert tone="danger" title="Error loading insights">
          {'error' in result ? result.error : 'MGD insights are unavailable'}
        </Alert>
      </PageLayout>
    )
  }

  // The client renders the PageLayout, so the period switch can sit in the header.
  return <MgdInsightsClient initialData={result.data} />
}
