import { Badge } from '@/ds'
import { formatDate } from '@/lib/dateUtils'
import {
  RIGHT_TO_WORK_EXPIRY_BADGE_LABEL,
  type RightToWorkExpiryFlag,
} from '@/lib/employees/right-to-work-expiry'

/**
 * The roster's flag for an ended (red) or soon-ending (amber) permission to work. Renders nothing
 * when there is nothing to flag, so a row or card can place it unconditionally.
 */
export function RightToWorkExpiryBadge({ flag }: { flag: RightToWorkExpiryFlag | null | undefined }) {
  if (!flag) return null
  const title = flag.state === 'expired'
    ? `Permission to work ended on ${formatDate(flag.date)}`
    : `Permission to work ends on ${formatDate(flag.date)}`
  return (
    <Badge tone={flag.state === 'expired' ? 'danger' : 'warning'} size="sm" title={title}>
      {RIGHT_TO_WORK_EXPIRY_BADGE_LABEL[flag.state]}
    </Badge>
  )
}
