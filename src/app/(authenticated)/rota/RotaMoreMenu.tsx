'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Dropdown, DropdownItem, Icon, Input, Modal, toast } from '@/ds';
import type { IconName } from '@/ds';
import { ResetCalendarLinkButton } from '@/components/features/calendar-links/ResetCalendarLinkButton';

/** A settings page reached from the rota's More menu (Pay Bands, Budgets). */
export interface RotaMenuLink {
  key: string;
  label: string;
  href: string;
  icon: IconName;
}

interface RotaMoreMenuProps {
  feedUrl: string;
  showCalendarSync?: boolean;
  /** Settings pages outside the rota's tab row, for people who can manage them. */
  links?: RotaMenuLink[];
}

/**
 * The rota's labelled "More" menu: the header's extras beyond Download PDF and Publish, so the
 * header never shows more than three actions. Subscribe to Calendar opens a dialog with the
 * person's calendar feed address; Sync Calendar re-syncs the shared rota calendar (only when it is
 * configured); the links go to the rota settings that live outside the tab row.
 *
 * A menu unmounts its items when it closes, which is the same click that chose the item, so the
 * feed dialog lives here, outside the menu, and the item only opens it.
 */
export default function RotaMoreMenu({ feedUrl, showCalendarSync, links = [] }: RotaMoreMenuProps) {
  const router = useRouter();
  const [feedOpen, setFeedOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(feedUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await fetch('/api/rota/resync-calendar', { method: 'POST' });
      const result = await res.json();
      if (result.success) {
        const parts = [`Synced ${result.weeksSynced} ${result.weeksSynced === 1 ? 'week' : 'weeks'}`];
        if (result.totalCreated > 0) parts.push(`${result.totalCreated} created`);
        if (result.totalUpdated > 0) parts.push(`${result.totalUpdated} updated`);
        if (result.totalFailed > 0) parts.push(`${result.totalFailed} failed`);
        toast.success(parts.join(' · '));
      } else {
        toast.error(result.error || 'Sync failed');
      }
    } catch {
      toast.error('Sync failed, check the logs');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <>
      <Dropdown
        width="auto"
        trigger={
          <Button type="button" variant="secondary" size="sm" iconRight={<Icon name="chevronDown" size={14} />}>
            More
          </Button>
        }
      >
        <DropdownItem icon={<Icon name="calendar" size={16} />} onClick={() => setFeedOpen(true)}>
          Subscribe to Calendar
        </DropdownItem>
        {showCalendarSync && (
          <DropdownItem icon={<Icon name="refresh" size={16} />} onClick={handleSync} disabled={syncing}>
            Sync Calendar
          </DropdownItem>
        )}
        {links.map((link) => (
          <DropdownItem key={link.key} icon={<Icon name={link.icon} size={16} />} onClick={() => router.push(link.href)}>
            {link.label}
          </DropdownItem>
        ))}
      </Dropdown>

      <Modal
        open={feedOpen}
        onClose={() => setFeedOpen(false)}
        title="Subscribe to Calendar"
        description="See all rota shifts in your calendar app. Rota changes appear within 24 hours of publishing (Google Calendar), or sooner in Apple Calendar and Outlook."
        width="md"
        footer={
          <Button type="button" variant="secondary" onClick={() => setFeedOpen(false)}>
            Close
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                type="text"
                readOnly
                value={feedUrl}
                aria-label="Calendar feed address"
                className="h-btn-h-sm truncate bg-surface-2 text-xs text-text-muted"
                onFocus={e => e.target.select()}
              />
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleCopy}
              className="shrink-0"
              icon={copied
                ? <Icon name="check" size={14} className="text-success" />
                : <Icon name="copy" size={14} />}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-text-muted">Link shared by mistake? Reset it and the old one stops working.</p>
            <ResetCalendarLinkButton kind="rota" />
          </div>

          <div className="space-y-1.5 border-t border-border pt-3">
            <p className="text-xs font-medium text-text-muted">How to subscribe:</p>
            <ul className="space-y-1 text-xs text-text-muted">
              <li><span className="font-medium text-text">Google Calendar</span>: Other calendars → From URL</li>
              <li><span className="font-medium text-text">Apple Calendar</span>: File → New Calendar Subscription</li>
              <li><span className="font-medium text-text">Outlook</span>: Add calendar → Subscribe from web</li>
            </ul>
          </div>
        </div>
      </Modal>
    </>
  );
}
