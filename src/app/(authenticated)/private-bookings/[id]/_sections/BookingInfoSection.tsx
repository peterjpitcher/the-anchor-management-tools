"use client";

import { formatDateFull } from "@/lib/dateUtils";
import type { PrivateBookingWithDetails } from "@/types/private-bookings";
import { Card, CardBody, CardHeader, DescriptionList } from '@/ds';

interface BookingInfoSectionProps {
  booking: PrivateBookingWithDetails;
}

export function BookingInfoSection({ booking }: BookingInfoSectionProps) {
  return (
    <>
      {/* Booking Info Card */}
      <Card>
        <CardHeader title="Booking Information" />
        <CardBody>
          <DescriptionList
            columns={1}
            items={[
              { key: 'id', label: 'Booking ID', value: <span className="font-mono">{booking.id.slice(0, 8)}</span> },
              { key: 'created', label: 'Created', value: formatDateFull(booking.created_at) },
              { key: 'updated', label: 'Last Updated', value: formatDateFull(booking.updated_at) },
              ...(booking.contract_version > 0
                ? [{ key: 'contract', label: 'Contract Version', value: `v${booking.contract_version}` }]
                : []),
            ]}
          />
        </CardBody>
      </Card>
    </>
  );
}
