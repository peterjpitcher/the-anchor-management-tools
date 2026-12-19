import type { CustomerCommunication } from '@/types/communications'

/**
 * Puts the newest page on top of whatever older pages staff have already loaded, so a refresh
 * (after a reply, an email or a server re-render) does not throw away "Load older" pages.
 */
export function mergeNewestPage(
  current: CustomerCommunication[],
  newest: CustomerCommunication[]
): CustomerCommunication[] {
  if (newest.length === 0) return current.length === 0 ? current : []
  const newestIds = new Set(newest.map((message) => message.id))
  const oldestNewAt = Date.parse(newest[0].created_at)
  const older = current.filter(
    (message) => !newestIds.has(message.id) && Date.parse(message.created_at) < oldestNewAt
  )
  return [...older, ...newest]
}
