import { redirect } from 'next/navigation';
import { Alert, Badge, Card, CardHeader, Empty, LinkButton, Stat, StatGrid } from '@/ds';
import { StandalonePageHeader } from '@/components/shells/StandaloneShell';
import type { LeaveRequest } from '@/app/actions/leave';
import { loadPortalLeave } from '@/lib/portal/leave';
import { lookupPortalWorker, NOT_LINKED_MESSAGE } from '@/lib/portal/worker';
import { CancelLeaveRequestButton } from './CancelLeaveRequestButton';
import { rotaLeaveStatusLabel, rotaLeaveStatusTone } from '@/lib/rota/status-ui';
import { leaveTypeLabel } from '@/lib/employees/leave-type-labels';

export const dynamic = 'force-dynamic';

function formatDate(iso: string): string {
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
}

function daysBetween(start: string, end: string): number {
  const ms = new Date(end + 'T00:00:00').getTime() - new Date(start + 'T00:00:00').getTime();
  return Math.round(ms / 86400000) + 1;
}

const PAGE_SUBTITLE = 'My holiday: your holiday requests and the days you have taken';

export default async function MyLeavePage() {
  const found = await lookupPortalWorker();
  if (found.kind === 'signed_out') redirect('/auth/login');
  if (found.kind !== 'worker') {
    return (
      <>
        <StandalonePageHeader title="My Holiday" subtitle={PAGE_SUBTITLE} />
        <Alert tone="warning">{found.kind === 'closed' ? found.message : NOT_LINKED_MESSAGE}</Alert>
      </>
    );
  }

  const { holidayYearLabel, requests: loadedRequests, usedDays, errors: loadErrors } =
    await loadPortalLeave(found.worker.employeeId);
  const requestsLoaded = loadedRequests !== null;
  const requests = loadedRequests ?? [];

  return (
    <>
      <StandalonePageHeader
        title="My Holiday"
        subtitle={PAGE_SUBTITLE}
        actions={
          <LinkButton href="/portal/leave/new" variant="primary" size="sm">
            Request Holiday
          </LinkButton>
        }
      />

      {loadErrors.length > 0 && (
        <Alert tone="danger">{loadErrors.join(' ')}</Alert>
      )}

      {/* A failed count shows a dash, never a made-up zero. */}
      <StatGrid columns={2}>
        <Stat
          label={`${holidayYearLabel} holiday taken`}
          value={usedDays !== null ? `${usedDays} day${usedDays !== 1 ? 's' : ''}` : '-'}
        />
      </StatGrid>

      {/* A failed list shows only the error above, never an empty list. */}
      {requestsLoaded && (
        <Card>
          <CardHeader title="Your Requests" />
          {requests.length === 0 ? (
            <Empty
              size="sm"
              title="No holiday requests yet"
              description="Ask for time off with Request Holiday."
            />
          ) : (
            <ul className="divide-y divide-border">
              {requests.map((req: LeaveRequest) => {
                const days = daysBetween(req.start_date, req.end_date);
                return (
                  <li key={req.id} className="p-pad-card">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium text-text">
                          {formatDate(req.start_date)}
                          {req.start_date !== req.end_date && ` – ${formatDate(req.end_date)}`}
                        </p>
                        {/* Days they said they cannot work are not holiday and are not counted in
                            the holiday taken above, so each request says which it is. */}
                        <p className="text-xs text-text-muted mt-0.5">
                          {leaveTypeLabel(req.leave_type)} · {days} calendar day{days !== 1 ? 's' : ''}
                        </p>
                        {req.note && (
                          <p className="text-xs text-text-muted italic mt-0.5">&ldquo;{req.note}&rdquo;</p>
                        )}
                      </div>
                      {/* The same colours and words as every manager screen that lists a holiday request. */}
                      <Badge tone={rotaLeaveStatusTone(req.status)} size="sm">
                        {rotaLeaveStatusLabel(req.status)}
                      </Badge>
                    </div>
                    {req.status === 'pending' && <CancelLeaveRequestButton requestId={req.id} />}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      )}
    </>
  );
}
