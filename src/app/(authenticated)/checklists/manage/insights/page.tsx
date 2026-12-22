import { redirect } from 'next/navigation'
import { viewerIsChecklistsSuperAdmin } from '../_lib/viewer-is-super-admin'
import { getChecklistInsights } from '@/app/actions/checklists-insights'
import { InsightsClient } from '../_components/InsightsClient'

export default async function ChecklistsInsightsPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>
}) {
  // Super-admin only, as its action is: anyone else is sent to Today rather than a refusal.
  if (!(await viewerIsChecklistsSuperAdmin())) redirect('/checklists/manage/today')
  const { from, to } = await searchParams
  const res = await getChecklistInsights(from, to)
  return <InsightsClient data={res.data} error={res.error} />
}
