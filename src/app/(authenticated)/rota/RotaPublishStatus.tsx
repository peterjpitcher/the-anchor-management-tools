'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button, ConfirmDialog, toast } from '@/ds';
import { publishRotaWeek } from '@/app/actions/rota';
import type { RotaEmployee, RotaShift, RotaWeek } from '@/app/actions/rota';
import { shiftIsUnpublished, getRemovedPublishedShifts, type PublishedShiftSnapshot } from '@/lib/rota/publish-status';
import type { WorkingTimeWarning } from '@/lib/rota/working-time';
import { displayName } from '@/lib/employees/display-name';
import { WorkingTimeWarningList } from './_shared/WorkingTimeWarningList';

export default function RotaPublishStatus({
  week,
  shifts,
  publishedShifts,
  canPublish,
  employees = [],
  workingTimeWarnings = [],
  workingTimeCheckFailed = false,
}: {
  week: RotaWeek;
  shifts: RotaShift[];
  publishedShifts: PublishedShiftSnapshot[];
  canPublish: boolean;
  employees?: RotaEmployee[];
  workingTimeWarnings?: WorkingTimeWarning[];
  workingTimeCheckFailed?: boolean;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const router = useRouter();
  const [publishPending, startPublishTransition] = useTransition();
  const publishedShiftById = new Map(publishedShifts.map(shift => [shift.id, shift]));
  const activeShifts = shifts.filter(shift => shift.status !== 'cancelled');
  const unpublishedShifts = activeShifts.filter(shift => shiftIsUnpublished(shift, week, publishedShiftById));
  // Deletions leave no live tile to flag, so also count shifts removed since publish.
  const removedShifts = getRemovedPublishedShifts(shifts, week, publishedShifts);
  const hasAnyUnpublished = unpublishedShifts.length > 0 || removedShifts.length > 0;
  const isPublished = week.status === 'published' && !hasAnyUnpublished;

  const publish = () => {
    startPublishTransition(async () => {
      const result = await publishRotaWeek(week.id);
      if (!result.success) {
        toast.error((result as { success: false; error: string }).error);
        return;
      }
      toast.success('Rota published');
      router.refresh();
    });
  };

  // Warnings never block publishing: the manager reads them first and can carry on.
  const needsConfirm = workingTimeWarnings.length > 0 || workingTimeCheckFailed;
  const handlePublish = () => {
    if (needsConfirm) setConfirmOpen(true);
    else publish();
  };

  // Rendered last in the page's header actions: the primary Publish button, while the week has
  // anything unpublished. The week's status shows as the Badge on the Schedule card, not here.
  if (isPublished || !canPublish) return null;
  return (
    <>
      <Button
        type="button"
        variant="primary"
        size="sm"
        onClick={handlePublish}
        loading={publishPending}
      >
        Publish
      </Button>
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={publish}
        title="Check working hours before publishing"
        tone="primary"
        confirmLabel="Publish anyway"
        cancelLabel="Go back"
        message={
          workingTimeCheckFailed ? (
            <p>The working hours checks could not run, so check hours, breaks and rest yourself.</p>
          ) : (
            <WorkingTimeWarningList
              warnings={workingTimeWarnings}
              employeeNameById={new Map(employees.map(emp => [emp.employee_id, displayName(emp, 'Unknown staff member')]))}
            />
          )
        }
      />
    </>
  );
}
