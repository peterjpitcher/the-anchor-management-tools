/**
 * Kiosk refusals the kiosk screen reacts to, shared by the clock (clock-core.ts) and the kiosk
 * client. A plain module with no server imports, so the client component can read it.
 */
export const ALREADY_CLOCKED_IN_MESSAGE = 'Already clocked in. Please clock out first.'
export const NO_OPEN_SESSION_MESSAGE = 'No open clock-in session found.'
export const NO_PIN_SET_MESSAGE = "You don't have a PIN yet. Ask a manager to set one."
export const WRONG_PIN_MESSAGE = 'Timeclock PIN did not match.'
