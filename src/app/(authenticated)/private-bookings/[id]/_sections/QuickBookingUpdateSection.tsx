"use client";

import { useState, useCallback } from "react";
import { addPrivateBookingNote } from '@/app/actions/privateBookingActions';
import { Button, Card, CardBody, CardHeader, FormFooter, Textarea, toast } from '@/ds';
import { withSubmitErrorToast, NOTE_MAX_LENGTH } from './shared';

interface QuickBookingUpdateSectionProps {
  bookingId: string;
  canEdit: boolean;
  refreshBooking: () => void;
}

/** A note for the team, saved to the booking's history. */
export function QuickBookingUpdateSection({ bookingId, canEdit, refreshBooking }: QuickBookingUpdateSectionProps) {
  const [noteText, setNoteText] = useState('');
  const [addingNote, setAddingNote] = useState(false);

  const handleAddNote = useCallback(async () => {
    if (addingNote) {
      return;
    }

    const trimmed = noteText.trim();
    if (!trimmed) {
      toast.error('Please enter a note before saving.');
      return;
    }

    if (!bookingId) {
      toast.error('Booking information is missing.');
      return;
    }

    setAddingNote(true);
    try {
      const result = await addPrivateBookingNote(bookingId, trimmed);
      if (result?.error) {
        toast.error(result.error);
        return;
      }

      toast.success('Note added to booking');
      setNoteText('');
      refreshBooking();
    } catch (error) {
      console.error('Error adding booking note:', error);
      toast.error('Failed to save note');
    } finally {
      setAddingNote(false);
    }
  }, [addingNote, bookingId, noteText, refreshBooking]);

  const handleNoteSubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      await handleAddNote();
    },
    [handleAddNote],
  );

  return (
    <>
      {canEdit && (
        <Card>
          <CardHeader title="Quick Booking Update" />
          <CardBody>
            <form onSubmit={withSubmitErrorToast(handleNoteSubmit)} className="space-y-4">
              <Textarea
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
                rows={4}
                maxLength={NOTE_MAX_LENGTH}
                aria-label="Quick booking update"
                placeholder="Capture quick updates, decisions, or follow-ups for the team."
              />
              <FormFooter
                start={
                  <span className="text-xs">
                    {noteText.length}/{NOTE_MAX_LENGTH} characters
                  </span>
                }
              >
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  loading={addingNote}
                  disabled={noteText.trim().length === 0}
                >
                  Add Note
                </Button>
              </FormFooter>
            </form>
          </CardBody>
        </Card>
      )}
    </>
  );
}
