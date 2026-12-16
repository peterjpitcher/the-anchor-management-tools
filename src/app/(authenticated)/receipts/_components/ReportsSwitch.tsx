import Link from 'next/link'
import { cn } from '@/lib/utils'
import { RECEIPTS_REPORTS, type ReportsView } from '../_shared/nav'

/**
 * The switch at the top of every Reports page: Monthly, Bank balance, Business health. Plain
 * links, so it works from server pages and keeps each report on its own address. Styled like the
 * DS Segmented group; the current page is marked with `aria-current` as well as the fill.
 */
export function ReportsSwitch({ current }: { current: ReportsView }): React.JSX.Element {
  return (
    <nav
      aria-label="Reports"
      className="inline-flex max-w-full self-start overflow-x-auto rounded-default border border-border bg-surface-2 p-0.5"
    >
      {RECEIPTS_REPORTS.map((report) => {
        const active = report.view === current
        return (
          <Link
            key={report.view}
            href={report.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'shrink-0 whitespace-nowrap rounded-sm px-3 py-1 text-ui font-medium transition-all duration-150 focus-visible:outline-hidden focus-visible:shadow-ring',
              active ? 'bg-surface text-text shadow-sm' : 'text-text-muted hover:text-text',
            )}
          >
            {report.label}
          </Link>
        )
      })}
    </nav>
  )
}
