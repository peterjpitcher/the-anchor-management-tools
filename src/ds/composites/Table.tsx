import React from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { shouldIgnoreRowClick } from './row-click'

/* ------------------------------------------------------------------ */
/*  Table: compound component with styled header, body, rows, cells   */
/*                                                                    */
/*  Server safe: no hooks and no 'use client'. The parts that take    */
/*  event handlers (the sortable TableHead and TablePagination) live  */
/*  in TableControls.tsx, a client file, and are re-exported here.    */
/* ------------------------------------------------------------------ */

export { TableHead, TablePagination } from './TableControls'
export type { TableHeadProps, TableSortDirection } from './TableControls'

/* --- Table wrapper --- */

interface TableProps {
  children: React.ReactNode
  className?: string
}

export function Table({ children, className }: TableProps) {
  return (
    <div className={cn('-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0', className)}>
      <table className="w-full min-w-[560px] border-collapse sm:min-w-0">
        {children}
      </table>
    </div>
  )
}

/* --- TableHeader --- */

interface TableHeaderProps {
  children: React.ReactNode
  className?: string
}

export function TableHeader({ children, className }: TableHeaderProps) {
  return (
    <thead className={cn('bg-surface-2', className)}>
      {children}
    </thead>
  )
}

/* --- TableBody --- */

interface TableBodyProps {
  children: React.ReactNode
  className?: string
}

export function TableBody({ children, className }: TableBodyProps) {
  return (
    <tbody className={cn('divide-y divide-border', className)}>
      {children}
    </tbody>
  )
}

/* --- TableRow --- */

interface TableRowProps {
  children: React.ReactNode
  className?: string
  /**
   * Where the row leads. The first `TableCell` (or the one marked `rowLink`) renders its content as a real link that
   * stretches over the whole row, so the row opens by keyboard, middle-click opens a new
   * tab and Next prefetches it. Buttons, inputs and other links in the row stay clickable.
   * Prefer this to `onClick` whenever the click only navigates.
   */
  href?: string
  /**
   * For a click that does more than navigate (opening a drawer, selecting). Clicks on
   * buttons, links, inputs and labels inside the row are ignored, and the row can be
   * focused and pressed with Enter or Space.
   */
  onClick?: () => void
}

export function TableRow({ children, className, onClick, href }: TableRowProps) {
  let content = children
  if (href) {
    // Hand the link to the cell marked `rowLink`, or else the first cell. Conditional
    // cells (false or null) are skipped and fragments are looked through.
    let hasMarkedCell = false
    forEachCell(children, (child) => {
      if (isTableCell(child) && child.props.rowLink) hasMarkedCell = true
    })
    let linked = false
    const link = (nodes: React.ReactNode): React.ReactNode =>
      React.Children.map(nodes, (child) => {
        if (linked || !React.isValidElement(child)) return child
        if (child.type === React.Fragment) {
          return <React.Fragment key={child.key}>{link((child.props as { children?: React.ReactNode }).children)}</React.Fragment>
        }
        if (hasMarkedCell && !(isTableCell(child) && child.props.rowLink)) return child
        linked = true
        if (!isTableCell(child)) return child
        return React.cloneElement(child, { href })
      })
    content = link(children)
  }

  const handleClick = onClick
    ? (event: React.MouseEvent<HTMLTableRowElement>) => {
        if (shouldIgnoreRowClick(event.target)) return
        onClick()
      }
    : undefined

  const handleKeyDown = onClick
    ? (event: React.KeyboardEvent<HTMLTableRowElement>) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onClick()
      }
    : undefined

  return (
    <tr
      data-row-link-row={href ? 'true' : undefined}
      className={cn(
        'hover:bg-surface-hover transition-colors',
        href && 'relative',
        (onClick || href) && 'cursor-pointer',
        onClick && 'focus-visible:outline-hidden focus-visible:shadow-ring-inset',
        className,
      )}
      tabIndex={onClick && !href ? 0 : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      {content}
    </tr>
  )
}

/* --- TableCell --- */

interface TableCellProps {
  children?: React.ReactNode
  className?: string
  align?: 'left' | 'right' | 'center'
  colSpan?: number
  /**
   * In a `TableRow href`, marks the cell whose content becomes the row's link (the first
   * cell otherwise). Use it when the first cell holds a checkbox or an action.
   */
  rowLink?: boolean
  /** Set by `TableRow href`; renders the content as the row's link. */
  href?: string
}

export function TableCell({ children, className, align = 'left', colSpan, href }: TableCellProps) {
  const alignClass = align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left'

  return (
    <td
      colSpan={colSpan}
      className={cn(
        'px-4 py-cell-y text-ui text-text whitespace-nowrap',
        alignClass,
        className,
      )}
    >
      {href ? <RowLink href={href}>{children}</RowLink> : children}
    </td>
  )
}

function forEachCell(nodes: React.ReactNode, visit: (child: React.ReactElement) => void) {
  React.Children.forEach(nodes, (child) => {
    if (!React.isValidElement(child)) return
    if (child.type === React.Fragment) {
      forEachCell((child.props as { children?: React.ReactNode }).children, visit)
      return
    }
    visit(child)
  })
}

function isTableCell(child: React.ReactNode): child is React.ReactElement<TableCellProps> {
  return React.isValidElement(child) && child.type === TableCell
}

/* --- RowLink --- */

/**
 * The link a clickable row is built on. Inside a row marked `data-row-link-row` (TableRow
 * href, DataTable getRowHref) it stretches over the row with an ::after overlay and the row's
 * other controls are lifted above it: see "CLICKABLE TABLE ROWS" in globals.css.
 */
export function RowLink({ href, children, className }: { href: string; children?: React.ReactNode; className?: string }) {
  return (
    <Link
      href={href}
      data-row-link="true"
      className={cn('text-inherit no-underline', className)}
    >
      {children}
    </Link>
  )
}
