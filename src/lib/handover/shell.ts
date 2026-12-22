/**
 * What the staff shell needs for links across and the read-only banner (SW-12, SW-13). The server
 * reads the switches and passes this to the browser; with the switches off it is empty.
 */
import { screenModule, MODULE_LABELS, type HandoverModule } from './modules'
import { linkedModules, newAppUrl, readOnlyModules } from './switches'

export interface HandoverShell {
  newAppUrl: string | null
  readOnly: HandoverModule[]
  linked: HandoverModule[]
}

export function handoverShell(): HandoverShell {
  return { newAppUrl: newAppUrl(), readOnly: [...readOnlyModules()], linked: [...linkedModules()] }
}

/** The address a menu link should open: the new app's for a module that has moved there. */
export function handoverHref(href: string, shell: HandoverShell | undefined): string {
  if (!shell?.newAppUrl) return href
  const moved = screenModule(href.split(/[?#]/)[0])
  return moved && shell.linked.includes(moved) ? `${shell.newAppUrl}${href}` : href
}

/** The banner for a screen, or null when its module has not moved. */
export function readOnlyBanner(
  path: string,
  shell: HandoverShell | undefined,
): { label: string; href: string | null } | null {
  const moved = screenModule(path)
  if (!moved || !shell?.readOnly.includes(moved)) return null
  return { label: MODULE_LABELS[moved], href: shell.newAppUrl ? `${shell.newAppUrl}${path}` : null }
}
