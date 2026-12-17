import Link from 'next/link'
import { cn } from '@/lib/utils'

export type ReceiptStatChipTone = 'default' | 'success' | 'warning' | 'danger'

export interface ReceiptStatChip {
  id: string
  label: string
  /** A number, or "?" when it could not be read. Unknown is never shown as 0. */
  value: number | string
  /** A short note after the value (for example "this month US$0.05"). */
  hint?: string
  /** Where the chip goes. A chip with no href is a plain figure, not a control. */
  href?: string
  /** The chip is the one the list is currently filtered by. */
  active?: boolean
  tone?: ReceiptStatChipTone
}

interface ReceiptStatStripProps {
  chips: ReceiptStatChip[]
  /** Names the strip for screen readers. */
  label?: string
  className?: string
}

const TONE_CLASSES: Record<ReceiptStatChipTone, string> = {
  default: 'border-border bg-surface text-text',
  success: 'border-success-border bg-success-soft text-success-fg',
  warning: 'border-warning-border bg-warning-soft text-warning-fg',
  danger: 'border-danger-border bg-danger-soft text-danger-fg',
}

/**
 * Figures in one row that never wraps: on a phone the row scrolls sideways. A chip with an
 * `href` filters the list it sits above; the active one is marked with a heavier border and
 * weight as well as `aria-current`, so it does not rely on colour. A server component, so the
 * Monthly page can use it too.
 */
export function ReceiptStatStrip({ chips, label = 'Summary', className }: ReceiptStatStripProps): React.JSX.Element {
  return (
    <ul aria-label={label} className={cn('flex flex-nowrap items-stretch gap-2 overflow-x-auto pb-1', className)}>
      {chips.map((chip) => {
        const tone = chip.tone ?? 'default'
        const classes = cn(
          'inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-default border px-3 py-1.5 text-ui',
          'focus-visible:outline-hidden focus-visible:shadow-ring',
          chip.active ? 'border-2 border-primary font-semibold' : TONE_CLASSES[tone],
          chip.active && 'bg-surface-2 text-text-strong',
          chip.href && !chip.active && 'transition-colors hover:bg-surface-hover',
        )
        const content = (
          <>
            <span>{chip.label}</span>
            <span className="font-semibold tabular-nums text-text-strong">{chip.value}</span>
            {chip.hint ? <span className="text-meta text-text-muted">{chip.hint}</span> : null}
          </>
        )
        return (
          <li key={chip.id} className="flex">
            {chip.href ? (
              <Link href={chip.href} className={classes} aria-current={chip.active ? 'true' : undefined} scroll={false}>
                {content}
              </Link>
            ) : (
              <span className={classes}>{content}</span>
            )}
          </li>
        )
      })}
    </ul>
  )
}
