import { redirect } from 'next/navigation'
import { viewerIsChecklistsSuperAdmin } from '../_lib/viewer-is-super-admin'
import { getChecklistProblems } from '@/app/actions/checklists-spotcheck'
import { ProblemsClient } from '../_components/ProblemsClient'

export default async function ChecklistsProblemsPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>
}) {
  // Super-admin only, as its action is: anyone else is sent to Today rather than a refusal.
  if (!(await viewerIsChecklistsSuperAdmin())) redirect('/checklists/manage/today')
  const { from, to } = await searchParams
  const res = await getChecklistProblems(from, to)
  return <ProblemsClient data={res.data} error={res.error} />
}
