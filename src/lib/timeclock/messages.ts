/**
 * Kiosk refusals the kiosk screen reacts to, shared by the clock (clock-core.ts) and the kiosk
 * client. A plain module with no server imports, so the client component can read it.
 */
export const ALREADY_CLOCKED_IN_MESSAGE = 'Already clocked in. Please clock out first.'
export const NO_OPEN_SESSION_MESSAGE = 'No open clock-in session found.'
