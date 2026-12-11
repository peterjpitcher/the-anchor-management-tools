/**
 * The Designated Premises Supervisor: the one person who may issue an alcohol sales
 * authorisation, and the name printed on the business's signature block. One place, so a change
 * of DPS is one edit. Pure: safe to import from the kind registry.
 */
export const DESIGNATED_PREMISES_SUPERVISOR = {
  name: 'Billy Summers',
  email: 'billy@orangejelly.co.uk',
} as const

/** The title printed under the DPS's name on the business's signature block. */
export const DPS_SIGNATORY_LINE = `${DESIGNATED_PREMISES_SUPERVISOR.name}, Designated Premises Supervisor`

/** Shown when anyone but the DPS tries to issue an authorisation. */
export const DPS_ONLY_MESSAGE =
  'Only the Designated Premises Supervisor (Billy Summers) can issue an alcohol sales authorisation. Ask Billy to send it from his own login.'

/** True when this login is the DPS's (case-insensitive, ignoring stray spaces). A missing email is never the DPS. */
export function isDesignatedPremisesSupervisor(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.trim().toLowerCase() === DESIGNATED_PREMISES_SUPERVISOR.email.toLowerCase()
}
