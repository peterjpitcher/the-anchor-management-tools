import { formatDateShort } from '@/lib/dateUtils'

/** The latest onboarding invite link sent to someone and not yet used. */
export interface PendingInviteInfo {
  /** When the link was created (ISO timestamp). */
  sentAt: string
  /** When the link stops working (ISO timestamp). */
  expiresAt: string
}

export function isInviteExpired(invite: PendingInviteInfo, now: Date = new Date()): boolean {
  return new Date(invite.expiresAt).getTime() <= now.getTime()
}

/** "Invite sent 3 Dec 2026, expires 10 Dec 2026", or "... expired 10 Dec 2026" once it has run out. */
export function describeInviteStatus(invite: PendingInviteInfo, now: Date = new Date()): string {
  const verb = isInviteExpired(invite, now) ? 'expired' : 'expires'
  return `Invite sent ${formatDateShort(invite.sentAt)}, ${verb} ${formatDateShort(invite.expiresAt)}`
}
