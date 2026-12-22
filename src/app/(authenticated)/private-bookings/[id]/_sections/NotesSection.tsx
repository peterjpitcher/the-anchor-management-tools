"use client";

import type { PrivateBookingWithDetails } from "@/types/private-bookings";
import { Card, CardBody, CardHeader, DescriptionList } from '@/ds';

interface NotesSectionProps {
  booking: PrivateBookingWithDetails;
  internalNotesForDisplay: string | null;
}

/** Requests, requirements and notes, when the booking has any. */
export function NotesSection({ booking, internalNotesForDisplay }: NotesSectionProps) {
  return (
    <>
      {/* Notes Section */}
      {(booking.customer_requests ||
        booking.internal_notes ||
        booking.contract_note ||
        booking.special_requirements ||
        booking.accessibility_needs) && (
        <Card>
          <CardHeader title="Notes & Requirements" />
          <CardBody>
            <DescriptionList
              columns={1}
              items={[
                { key: 'customer_requests', label: 'Customer Requests', value: booking.customer_requests },
                { key: 'special_requirements', label: 'Special Requirements', value: booking.special_requirements },
                { key: 'accessibility_needs', label: 'Accessibility Needs', value: booking.accessibility_needs },
                { key: 'internal_notes', label: 'Internal Notes', value: internalNotesForDisplay },
                { key: 'contract_note', label: 'Contract Note', value: booking.contract_note },
              ]
                .filter((note) => Boolean(note.value))
                .map((note) => ({
                  ...note,
                  value: <span className="whitespace-pre-wrap text-text-muted">{note.value}</span>,
                }))}
            />
          </CardBody>
        </Card>
      )}
    </>
  );
}
