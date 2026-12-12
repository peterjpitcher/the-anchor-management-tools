import type { SigningWordingInput } from './training-wording'

/**
 * The words a worker confirms for a pay change notice. Pure, so the kind registry that uses it
 * stays safe in the browser.
 */

export const PAY_CHANGE_NOTICE_TITLE = 'Notice of a change to your rate of pay'

/** The worker confirms they have read it. It is a notice, not a request for agreement. */
export function payChangeNoticeWording(input: SigningWordingInput): string | null {
  void input
  return 'I confirm that I have read this notice of a change to my rate of pay.'
}

/** Why the rate changed, for the sentence on the notice. */
export type PayChangeReason = 'personal_rate' | 'age_band_rate' | 'age_band_birthday'

export const PAY_CHANGE_REASON_TEXT: Record<PayChangeReason, string> = {
  personal_rate: 'Your personal hourly rate has changed.',
  age_band_rate: 'The hourly rate for your age band has changed.',
  age_band_birthday: 'You have moved into a different age band, which has a different hourly rate.',
}
