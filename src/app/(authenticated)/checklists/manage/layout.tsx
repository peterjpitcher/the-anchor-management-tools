import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { ChecklistsManageAccessProvider } from './_components/ChecklistsManageAccess'
import { viewerIsChecklistsSuperAdmin } from './_lib/viewer-is-super-admin'

// Permission gate for the manager tabs. Each page renders its own PageLayout with
// CHECKLISTS_MANAGE_LAYOUT (checklists/_shared/nav.ts), so a tab can put its actions in the
// header and the active tab comes from the path. The role lookup tells the tabs whether to show
// the super-admin-only ones (Weekly Review, Insights, Problems).
export default async function ChecklistsManageLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const [canManage, isSuperAdmin] = await Promise.all([
    checkUserPermission('checklists', 'manage'),
    viewerIsChecklistsSuperAdmin(),
  ])
  if (!canManage) redirect('/unauthorized')

  return <ChecklistsManageAccessProvider isSuperAdmin={isSuperAdmin}>{children}</ChecklistsManageAccessProvider>
}
