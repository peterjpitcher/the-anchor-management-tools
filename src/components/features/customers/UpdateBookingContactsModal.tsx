'use client'

import { ConfirmDialog, toast } from '@/ds'
import { updateUpcomingPrivateBookingContacts } from '@/app/actions/customers'
import type { BookingContactOffer } from '@/services/private-bookings/contact-sync'

export interface UpdateBookingContactsModalProps {
  customerId: string | null
  /** What updateCustomer handed back: the upcoming hires still on the old details. Empty closes it. */
  offers: BookingContactOffer[]
  onClose: () => void
}

/**
 * After staff change a customer's phone or email, offer to bring the upcoming private hires that
 * still carry the old ones up to date (BK-163). Used wherever a customer can be edited, so the
 * offer is made where the change was saved. Only the fields that matched the old details change.
 *
 * It asks one question and has no fields, so it is a DS ConfirmDialog: that gives the loading
 * state, blocks closing while the update runs, and shows a failure inside the dialog.
 */
export function UpdateBookingContactsModal({ customerId, offers, onClose }: UpdateBookingContactsModalProps): React.JSX.Element {
  const count = offers.length

  const update = async (): Promise<void> => {
    if (!customerId) return
    const result = await updateUpcomingPrivateBookingContacts(customerId, offers)
    if (result.error) {
      // ConfirmDialog shows the message in the dialog and keeps it open for another try.
      throw new Error(result.error)
    }
    toast.success(result.updated === 1 ? '1 private booking updated' : `${result.updated ?? 0} private bookings updated`)
  }

  return (
    <ConfirmDialog
      open={count > 0 && Boolean(customerId)}
      onClose={onClose}
      onConfirm={update}
      title="Update Upcoming Private Bookings"
      message={`${
        count === 1
          ? 'One upcoming private booking still has the old phone number or email address, so its texts and emails would keep going there.'
          : `${count} upcoming private bookings still have the old phone number or email address, so their texts and emails would keep going there.`
      } Update them to the new details?`}
      confirmLabel="Update Bookings"
      cancelLabel="Leave Them"
      loadingText="Updating..."
      tone="primary"
    />
  )
}
