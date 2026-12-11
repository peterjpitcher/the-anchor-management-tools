import type { SigningWordingInput } from './training-wording'
import { DPS_SIGNATORY_LINE } from './dps'

/**
 * The words a worker agrees to for the staff handbook, and the business's words on the alcohol
 * sales authorisation. Pure, so the kind registry that uses them stays safe in the browser.
 */

export const STAFF_HANDBOOK_TITLE = 'Staff handbook and privacy notice'
export const ALCOHOL_SALES_AUTHORISATION_TITLE = 'Alcohol sales authorisation'

/** The worker confirms the handbook was read and understood, and the privacy notice was read. */
export function staffHandbookWording(input: SigningWordingInput): string | null {
  void input
  return 'I confirm that I have read and understood the staff handbook, and that I have read the privacy notice.'
}

/** The business's words, recorded when the DPS signs as it sends. */
export function alcoholAuthorisationCompanyWording(input: SigningWordingInput): string | null {
  return `Issued and signed for the business by ${DPS_SIGNATORY_LINE}: "${input.title}".`
}
