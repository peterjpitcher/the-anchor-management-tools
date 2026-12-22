import { redirect } from 'next/navigation';
import { Card, CardBody, CardHeader } from '@/ds';
import { StandalonePageHeader } from '@/components/shells/StandaloneShell';
import LeaveRequestForm from '../LeaveRequestForm';
import { lookupPortalWorker } from '@/lib/portal/worker';

export const dynamic = 'force-dynamic';

export default async function NewLeaveRequestPage() {
  const found = await lookupPortalWorker();
  if (found.kind === 'signed_out') redirect('/auth/login');
  // My Holiday says why: not linked, or past their last working day.
  if (found.kind !== 'worker') redirect('/portal/leave');

  return (
    <>
      <StandalonePageHeader
        title="Request Holiday"
        subtitle="Select the dates you'd like to request off"
        backButton={{ label: 'Back to My Holiday', href: '/portal/leave' }}
      />

      <Card>
        <CardHeader title="Holiday Dates" />
        <CardBody>
          <LeaveRequestForm employeeId={found.worker.employeeId} />
        </CardBody>
      </Card>
    </>
  );
}
