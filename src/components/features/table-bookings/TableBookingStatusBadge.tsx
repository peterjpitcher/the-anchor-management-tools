import { Badge } from '@/ds'
import { cn } from '@/lib/utils'
import { getTableBookingStatusBadgeProps, getTableBookingStatusLabel } from '@/lib/table-bookings/ui'

/**
 * A booking's status as a DS Badge, coloured by its tone (owner decision D4) rather than by class
 * names, so every screen draws a status the same way. Shows the status label unless given children.
 */
export function TableBookingStatusBadge({
  state,
  size,
  className,
  children,
}: {
  state: string | null | undefined
  size?: 'sm'
  className?: string
  children?: React.ReactNode
}) {
  const { tone, className: toneClassName } = getTableBookingStatusBadgeProps(state)
  return (
    <Badge tone={tone} size={size} className={cn(toneClassName, className)}>
      {children ?? getTableBookingStatusLabel(state)}
    </Badge>
  )
}
