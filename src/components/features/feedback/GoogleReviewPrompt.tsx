'use client'

import { GuestButton } from '@/components/features/guest/GuestButton'
import { GuestDialog } from '@/components/features/guest/GuestDialog'
import { GOOGLE_REVIEW_URL } from '@/lib/feedback/google-review-url'

interface GoogleReviewPromptProps {
  open: boolean
  onClose: () => void
}

/**
 * The pop-up on the private feedback form that asks a guest who has just chosen 4 or 5 stars
 * to put their review on Google as well (owner decision, 15 December 2026: three 5-star
 * reviews had gone to the private form only). The owner chose to show it for 4 and 5 stars
 * only, having been told that Google's policy for Business Profiles bars businesses from
 * selectively soliciting positive reviews (https://support.google.com/business/answer/7400114).
 * The /feedback landing page itself still offers Google and the private form equally.
 *
 * Google opens in a new tab, so the guest's private feedback is still on the form when they
 * come back.
 */
export function GoogleReviewPrompt({ open, onClose }: GoogleReviewPromptProps): React.JSX.Element {
  return (
    <GuestDialog
      open={open}
      onClose={onClose}
      title="Thank you"
      description="If you've enjoyed your meal with us, please leave your review on Google."
    >
      <GuestButton as="a" href={GOOGLE_REVIEW_URL} external variant="primary" size="md" fullWidth>
        Leave a Google review
      </GuestButton>
      <GuestButton as="button" type="button" variant="link" onClick={onClose}>
        Not now, carry on here
      </GuestButton>
    </GuestDialog>
  )
}
