/**
 * Every switch for the hand-over to the rebuilt app (SW-12, SW-13, SW-18 to SW-21, SW-23).
 *
 * All are environment variables, read at call time, and all are off unless set. With none set
 * the app behaves as it did before this folder existed. No import outside this folder, so the
 * proxy and the browser-free libraries can use it. See docs/rebuildHandover.md.
 */
import { HANDOVER_MODULES, WAVES, type HandoverModule } from './modules'

/** A comma list of module names and wave names (`wave1`). Unknown names are reported, not guessed. */
function modulesFrom(variable: string): ReadonlySet<HandoverModule> {
  const found = new Set<HandoverModule>()
  for (const name of (process.env[variable] ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
    if (name in WAVES) WAVES[name as keyof typeof WAVES].forEach((module) => found.add(module))
    else if ((HANDOVER_MODULES as readonly string[]).includes(name)) found.add(name as HandoverModule)
    else console.error(`[handover] ${variable} names "${name}", which is not a module or a wave`)
  }
  return found
}

const isOn = (variable: string): boolean => process.env[variable]?.trim() === 'true'

export const readOnlyModules = (): ReadonlySet<HandoverModule> => modulesFrom('HANDOVER_READ_ONLY')
export const linkedModules = (): ReadonlySet<HandoverModule> => modulesFrom('HANDOVER_LINKS')

export const isReadOnly = (module: HandoverModule): boolean => readOnlyModules().has(module)

/** The new app's address without a trailing slash, or null. */
export function newAppUrl(): string | null {
  return process.env.HANDOVER_NEW_APP_URL?.trim().replace(/\/+$/, '') || null
}

export const consentCopyOn = (): boolean => isOn('HANDOVER_CONSENT_COPY')
export const forwardedEventsOn = (): boolean => isOn('HANDOVER_FORWARDED_EVENTS')
export const invoiceNumbersFromNewApp = (): boolean => isOn('HANDOVER_INVOICE_NUMBERS')
export const newAppFiguresOn = (): boolean => isOn('HANDOVER_FIGURES')
