/**
 * The one read-only check (SW-12). Everything that refuses a change for a moved module asks here.
 */
import { MODULE_LABELS, PERMISSION_MODULES, READ_PERMISSIONS, type HandoverModule } from './modules'
import { isReadOnly, newAppUrl } from './switches'

export function readOnlyMessage(module: HandoverModule): string {
  const url = newAppUrl()
  return `${MODULE_LABELS[module]} can no longer be changed here. Use the new app${url ? ` at ${url}` : ''}.`
}

/** For a guest or a new starter on a link, who has no use for the staff wording. */
export const GUEST_READ_ONLY_MESSAGE = 'This can no longer be done on this page. Please contact us.'

/** The message to refuse with, or null when the module may still be changed here. */
export function readOnlyRefusal(module: HandoverModule, audience: 'staff' | 'guest' = 'staff'): string | null {
  if (!isReadOnly(module)) return null
  return audience === 'guest' ? GUEST_READ_ONLY_MESSAGE : readOnlyMessage(module)
}

export class ReadOnlyModuleError extends Error {
  constructor(module: HandoverModule) {
    super(readOnlyMessage(module))
    this.name = 'ReadOnlyModuleError'
  }
}

/** Throws for a moved module. For actions and helpers that already report failures by throwing. */
export function assertWritable(module: HandoverModule): void {
  if (isReadOnly(module)) throw new ReadOnlyModuleError(module)
}

/** True when this permission is a change to a module that has moved. */
export function permissionIsReadOnly(permissionModule: string, action: string): boolean {
  const moved = PERMISSION_MODULES[permissionModule]
  return Boolean(moved) && !READ_PERMISSIONS.has(action) && isReadOnly(moved)
}
