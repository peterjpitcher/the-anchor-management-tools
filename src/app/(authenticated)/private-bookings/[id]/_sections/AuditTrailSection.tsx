"use client";

import { formatDateTime12Hour } from "@/lib/dateUtils";
import type { PrivateBookingWithDetails } from "@/types/private-bookings";
import { Card, CardBody, CardHeader, Empty, Icon, LinkButton } from '@/ds';

export type AuditEntry = NonNullable<PrivateBookingWithDetails['audit_trail']>[number]

const getAuditActor = (entry: AuditEntry): string => {
  const profile = entry.performed_by_profile
  if (profile) {
    if (profile.full_name && profile.full_name.trim().length > 0) {
      return profile.full_name
    }
    if (profile.email) {
      return profile.email
    }
  }

  const metadata = (entry.metadata ?? {}) as Record<string, unknown>
  if (typeof metadata.actor_name === 'string' && metadata.actor_name.trim().length > 0) {
    return metadata.actor_name
  }
  if (typeof metadata.user_email === 'string' && metadata.user_email.trim().length > 0) {
    return metadata.user_email
  }

  if (entry.performed_by) {
    return 'Team member'
  }

  return 'System'
}

const formatAuditAction = (action: string): string => {
  const labels: Record<string, string> = {
    note_added: 'Added a note',
    contract_generated: 'Generated contract',
    status_updated: 'Updated status',
    sms_sent: 'Sent SMS',
    email_sent: 'Sent Email'
  }

  if (labels[action]) {
    return labels[action]
  }

  return action
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

const getAuditDetails = (entry: AuditEntry): string | null => {
  let metadata = (entry.metadata ?? {}) as Record<string, unknown>

  // Handle stringified JSON
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata)
    } catch {
      // If parsing fails, treat it as an empty object or log error
      console.error('Failed to parse metadata JSON:', metadata)
      metadata = {}
    }
  }

  if (entry.action === 'note_added') {
    if (typeof metadata.note_text === 'string' && metadata.note_text.trim().length > 0) {
      return metadata.note_text
    }
    if (typeof entry.new_value === 'string' && entry.new_value.trim().length > 0) {
      return entry.new_value
    }
    return null
  }

  if (entry.action === 'contract_generated') {
    if (metadata.contract_version !== undefined && metadata.contract_version !== null) {
      return `Generated contract version ${metadata.contract_version}.`
    }
    return 'Generated updated contract.'
  }

  if (entry.action === 'sms_sent' || entry.action === 'sms_failed' || entry.action === 'sms_queued') {
    const parts = [];
    
    const recipient = metadata.recipient || metadata.to || metadata.customer_phone;
    if (recipient) {
      parts.push(`To: ${recipient}`);
    }

    const messageBody = metadata.message || metadata.message_body || metadata.body;
    if (messageBody) {
      parts.push(`"${messageBody}"`);
    }

    if (entry.action === 'sms_failed' && metadata.error) {
      parts.push(`Error: ${metadata.error}`);
    }
    
    return parts.length > 0 ? parts.join('\n') : 'SMS details unavailable.'
  }

  if (entry.field_name && entry.old_value && entry.new_value) {
    const fieldLabel = entry.field_name
      .split('_')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
    return `${fieldLabel}: ${entry.old_value} → ${entry.new_value}`
  }

  if (typeof metadata.description === 'string' && metadata.description.trim().length > 0) {
    return metadata.description
  }

  if (typeof metadata.note_preview === 'string' && metadata.note_preview.trim().length > 0) {
    return metadata.note_preview
  }

  return null
}

interface AuditTrailSectionProps {
  bookingId: string;
  auditTrail: AuditEntry[];
  /** Older history was left out; offer the full list. */
  hasMore?: boolean;
}

/** What happened to the booking, newest first. */
export function AuditTrailSection({ bookingId, auditTrail, hasMore = false }: AuditTrailSectionProps) {
  return (
    <Card>
      <CardHeader title="Audit Trail" />
        {auditTrail.length === 0 ? (
          <Empty
            size="sm"
            icon={<Icon name="clock" size={48} />}
            title="No history yet"
            description="Updates and actions for this booking will appear here."
          />
        ) : (
          <CardBody>
          <ul className="space-y-4">
            {auditTrail.map((entry) => {
              const details = getAuditDetails(entry)
              return (
                <li key={entry.id} className="relative pl-5">
                  <span className="absolute left-0 top-2 h-2 w-2 rounded-full bg-primary" />
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-medium text-text">
                        {getAuditActor(entry)}
                      </p>
                      <span className="text-xs text-text-muted">
                        {formatDateTime12Hour(entry.performed_at)}
                      </span>
                    </div>
                    <p className="text-sm text-text-muted">
                      {formatAuditAction(entry.action)}
                    </p>
                    {details && (
                      <p className="text-sm text-text-muted whitespace-pre-wrap">
                        {details}
                      </p>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
          {hasMore && (
            <div className="mt-4">
              <LinkButton
                href={`/private-bookings/${encodeURIComponent(bookingId)}?history=all`}
                variant="secondary"
                size="sm"
              >
                Show Full History
              </LinkButton>
            </div>
          )}
          </CardBody>
        )}
    </Card>
  );
}
