import { getEmployeeChangesSummary } from '@/app/actions/employee-history'
import { formatDateTime } from '@/lib/dateUtils'
import { Alert, Card, CardBody, CardHeader, Empty, PageLoading } from '@/ds'

/** How many changes the panel lists. The query asks for no more than this. */
export const RECENT_CHANGES_LIMIT = 5

interface EmployeeRecentChangesProps {
  employeeId: string
}

function RecentChangesCard({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <Card>
      <CardHeader title="Recent Changes" />
      <CardBody>{children}</CardBody>
    </Card>
  )
}

/** Shown while the panel loads on the server (wrap EmployeeRecentChanges in Suspense with it). */
export function EmployeeRecentChangesFallback(): React.JSX.Element {
  return (
    <RecentChangesCard>
      <PageLoading inline label="Loading recent changes" className="py-6" />
    </RecentChangesCard>
  )
}

/**
 * The last few changes to an employee record. A server component: it loads on the server, five
 * rows at most, and streams in beside the rest of the page. The action checks employees/view.
 */
export async function EmployeeRecentChanges({ employeeId }: EmployeeRecentChangesProps): Promise<React.JSX.Element> {
  const result = await getEmployeeChangesSummary(employeeId, undefined, undefined, RECENT_CHANGES_LIMIT)

  // A failed load says so; it is never shown as "no changes".
  if (result.error?.startsWith('Insufficient permissions')) {
    return (
      <RecentChangesCard>
        <p className="text-sm text-text-muted">You do not have permission to view recent changes.</p>
      </RecentChangesCard>
    )
  }
  if (result.error) {
    return (
      <RecentChangesCard>
        <Alert tone="danger" size="sm">Recent changes are temporarily unavailable.</Alert>
      </RecentChangesCard>
    )
  }

  const changes = (result.data ?? []).slice(0, RECENT_CHANGES_LIMIT)

  if (changes.length === 0) {
    return (
      <RecentChangesCard>
        <Empty size="sm" title="No changes in the last 30 days" />
      </RecentChangesCard>
    )
  }

  return (
    <RecentChangesCard>
      <ul className="divide-y divide-border">
        {changes.map((change, index) => (
          <li key={`${change.change_date}-${index}`} className="py-3 text-sm first:pt-0 last:pb-0">
            <p className="text-text">{change.summary || 'Employee record updated'}</p>
            <p className="mt-1 text-xs text-text-muted">
              by {change.changed_by || 'System'} • {formatDateTime(change.change_date)}
            </p>
          </li>
        ))}
      </ul>
    </RecentChangesCard>
  )
}
