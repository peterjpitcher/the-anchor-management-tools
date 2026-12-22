'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, ConfirmDialog, Icon, toast } from '@/ds';
import { resetPortalCalendarLink, resetRotaFeedLink } from '@/app/actions/calendar-links';

interface ResetCalendarLinkButtonProps {
  /** portal: the caller's own staff portal link. rota: the caller's own rota feed link. */
  kind: 'portal' | 'rota';
}

/**
 * Resets the caller's calendar feed address, so a link that was shared by mistake stops working.
 * Asks first, because every calendar subscribed with the old address stops updating; the page
 * then refreshes to show the new address.
 */
export function ResetCalendarLinkButton({ kind }: ResetCalendarLinkButtonProps) {
  const router = useRouter();
  const [confirmOpen, setConfirmOpen] = useState(false);

  const handleConfirm = async (): Promise<void> => {
    const result = kind === 'portal' ? await resetPortalCalendarLink() : await resetRotaFeedLink();
    if (!result.success) {
      toast.error(result.error);
      return;
    }
    toast.success('Calendar link reset. Subscribe again with the new link.');
    router.refresh();
  };

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => setConfirmOpen(true)}
        icon={<Icon name="refresh" size={14} />}
      >
        Reset Calendar Link
      </Button>
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={handleConfirm}
        title="Reset Calendar Link"
        message="The current link stops working straight away, and any calendar subscribed with it stops updating. Subscribe again with the new link afterwards."
        confirmLabel="Reset Link"
        cancelLabel="Keep Link"
        tone="danger"
      />
    </>
  );
}
