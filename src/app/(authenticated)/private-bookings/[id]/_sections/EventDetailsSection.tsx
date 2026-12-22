"use client";

import { formatDateFull, formatTime12Hour } from "@/lib/dateUtils";
import type { PrivateBookingWithDetails } from "@/types/private-bookings";
import { Alert, Badge, Button, Card, CardBody, CardHeader, DescriptionList, Icon } from '@/ds';
import { privateBookingStatusLabel, privateBookingStatusTone } from '../../_shared/status-ui';
import { formatEndTime } from './shared';

interface EventDetailsSectionProps {
  booking: PrivateBookingWithDetails;
  isDateTbd: boolean;
  canEdit: boolean;
  sendingCalendarInvite: boolean;
  handleResendCalendarInvite: () => void;
}

/** When, how many, and how to reach the customer. */
export function EventDetailsSection({
  booking,
  isDateTbd,
  canEdit,
  sendingCalendarInvite,
  handleResendCalendarInvite,
}: EventDetailsSectionProps) {
  return (
    <Card>
      <CardHeader
        title="Event Details"
        action={
          <Badge tone={privateBookingStatusTone(booking.status)}>
            {privateBookingStatusLabel(booking.status)}
          </Badge>
        }
      />
      <CardBody className="space-y-4">
        <DescriptionList
          items={[
            {
              key: 'event_date',
              label: 'Event Date',
              value: isDateTbd ? (
                <span className="flex items-center font-medium text-warning-fg">
                  <Icon name="calendar" size={20} className="text-warning mr-2" />
                  To be confirmed
                </span>
              ) : (
                <>
                  <span className="flex items-center">
                    <Icon name="calendar" size={20} className="text-text-subtle mr-2" />
                    {formatDateFull(booking.event_date)}
                  </span>
                  {booking.setup_date && (
                    <span className="mt-1 block text-text-muted">
                      Setup: {formatDateFull(booking.setup_date)}
                    </span>
                  )}
                </>
              ),
            },
            {
              key: 'time',
              label: 'Time',
              value: isDateTbd ? (
                <span className="flex items-center font-medium text-warning-fg">
                  <Icon name="clock" size={20} className="text-warning mr-2" />
                  To be confirmed
                </span>
              ) : (
                <>
                  <span className="flex items-center">
                    <Icon name="clock" size={20} className="text-text-subtle mr-2" />
                    {formatTime12Hour(booking.start_time)} -{' '}
                    {formatEndTime(booking)}
                  </span>
                  {booking.setup_time && (
                    <span className="mt-1 block text-text-muted">
                      Setup: {formatTime12Hour(booking.setup_time || null)}
                    </span>
                  )}
                </>
              ),
            },
            {
              key: 'guest_count',
              label: 'Guest Count',
              value: (
                <span className="flex items-center">
                  <Icon name="users" size={20} className="text-text-subtle mr-2" />
                  {booking.guest_count ?? "TBC"} guests
                </span>
              ),
            },
            // BK-188: the room a website enquiry asked for. It holds nothing: staff add the
            // room to the booking when it is agreed.
            ...(booking.requested_space_name
              ? [{
                  key: 'requested_space',
                  label: 'Room Asked For',
                  value: (
                    <span className="flex items-center">
                      <Icon name="home" size={20} className="text-text-subtle mr-2" />
                      {booking.requested_space_name}
                    </span>
                  ),
                }]
              : []),
            {
              key: 'event_type',
              label: 'Event Type',
              value: (
                <span className="flex items-center">
                  <Icon name="sparkles" size={20} className="text-text-subtle mr-2" />
                  {booking.event_type || "Private Event"}
                </span>
              ),
            },
            {
              key: 'contact_phone',
              label: 'Contact Phone',
              value: (
                <span className="flex items-center">
                  <Icon name="phone" size={20} className="text-text-subtle mr-2" />
                  {booking.contact_phone ? (
                    <a
                      href={`tel:${booking.contact_phone}`}
                      className="text-primary hover:underline"
                    >
                      {booking.contact_phone}
                    </a>
                  ) : (
                    <span className="text-text-muted">Not provided</span>
                  )}
                </span>
              ),
            },
            {
              key: 'contact_email',
              label: 'Contact Email',
              value: (
                <>
                  <span className="flex items-center">
                    <Icon name="mail" size={20} className="text-text-subtle mr-2" />
                    {booking.contact_email ? (
                      <a
                        href={`mailto:${booking.contact_email}`}
                        className="text-primary hover:underline"
                      >
                        {booking.contact_email}
                      </a>
                    ) : (
                      <span className="text-text-muted">Not provided</span>
                    )}
                  </span>
                  {canEdit &&
                    booking.contact_email &&
                    (booking.status === 'confirmed' || booking.status === 'completed') && (
                      <span className="mt-2 block">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          loading={sendingCalendarInvite}
                          disabled={sendingCalendarInvite}
                          onClick={handleResendCalendarInvite}
                          icon={<Icon name="calendar" size={16} />}
                        >
                          Resend Calendar Invite
                        </Button>
                      </span>
                    )}
                </>
              ),
            },
            {
              key: 'source',
              label: 'Booking Source',
              value: (
                <span className="flex items-center">
                  <Icon name="building" size={20} className="text-text-subtle mr-2" />
                  {booking.source || "Direct"}
                </span>
              ),
            },
          ]}
        />

        {booking.balance_due_date && (
          <Alert
            tone="warning"
            title={`Balance & final details due by ${formatDateFull(booking.balance_due_date)}`}
          />
        )}
      </CardBody>
    </Card>
  );
}
