'use client'

import { ReactNode, HTMLAttributes, useState, useEffect, useSyncExternalStore, Fragment } from 'react'
import { cn } from '@/lib/utils'
import { Checkbox } from '@/ds/primitives/Checkbox'
import { Spinner } from '@/ds/primitives/Spinner'
import { Empty } from '@/ds/primitives/Empty'
import { SHELL_MEDIA_QUERY } from '@/ds/tokens'
import { Icon } from '../icons'
import { shouldIgnoreRowClick } from './row-click'
import { RowLink } from './Table'

type Layout = 'mobile' | 'desktop' | 'unknown'

function subscribeToShell(onChange: () => void) {
  if (typeof window.matchMedia !== 'function') return () => {}
  const media = window.matchMedia(SHELL_MEDIA_QUERY)
  media.addEventListener?.('change', onChange)
  return () => media.removeEventListener?.('change', onChange)
}

function readShellLayout(): Layout {
  if (typeof window.matchMedia !== 'function') return 'desktop'
  return window.matchMedia(SHELL_MEDIA_QUERY).matches ? 'mobile' : 'desktop'
}

/**
 * Phone cards or desktop table, at the app's shell breakpoint. The server and the hydration
 * render do not know the width, so they render both and let CSS (`shell:hidden`,
 * `max-shell:hidden`) show the right one; straight after hydration, and on every client-side
 * navigation, only the matching view renders. A phone never paints the desktop table first.
 */
function useShellLayout(): Layout {
  return useSyncExternalStore(subscribeToShell, readShellLayout, () => 'unknown')
}

export interface Column<T = unknown> {
  key: string
  header: string | ReactNode
  cell: (row: T) => ReactNode
  sortable?: boolean
  sortFn?: (a: T, b: T) => number
  width?: string
  align?: 'left' | 'center' | 'right'
  hideOnMobile?: boolean
  className?: string
}

export type DataTableSortDirection = 'asc' | 'desc'

export interface DataTableProps<T = unknown> extends HTMLAttributes<HTMLDivElement> {
  data: T[]
  columns: Column<T>[]
  getRowKey: (row: T) => string | number
  loading?: boolean
  emptyMessage?: string
  emptyDescription?: string
  emptyAction?: ReactNode
  selectable?: boolean
  rowClassName?: (row: T) => string | undefined
  selectedKeys?: Set<string | number>
  onSelectionChange?: (keys: Set<string | number>) => void
  onRowClick?: (row: T) => void
  clickableRows?: boolean
  /**
   * Where a row leads, for a row whose click only navigates. The first column's content
   * renders as a real link that stretches over the row (and over the phone card), so the
   * row opens by keyboard, middle-click opens a new tab and Next prefetches it. Return
   * nothing for a row that should not link. Prefer this to `onRowClick` + `router.push`.
   */
  getRowHref?: (row: T) => string | null | undefined
  stickyHeader?: boolean
  size?: 'sm' | 'md' | 'lg'
  bordered?: boolean
  striped?: boolean
  renderMobileCard?: (row: T) => ReactNode
  expandable?: boolean
  renderExpandedContent?: (row: T) => ReactNode
  defaultExpandedKeys?: Array<string | number>
  /**
   * Controlled sorting, for a list the server sorts and pages: the key of the sorted column,
   * or `null` for no sort. When this is set (even to `null`) the table shows the rows in the
   * order given and only reports header clicks through `onSortChange`. Leave it undefined and
   * the table sorts the rows itself, as before.
   */
  sortKey?: string | null
  /** The controlled sort direction (default `asc`). Only read when `sortKey` is set. */
  sortDirection?: DataTableSortDirection
  /**
   * Called when a sortable header is pressed, with the column key and the direction it asks
   * for: `asc` for a new column, the opposite direction for the current one. Fires in both modes.
   */
  onSortChange?: (key: string, direction: DataTableSortDirection) => void
}

export function DataTable<T = unknown>({
  data,
  columns,
  getRowKey,
  loading = false,
  emptyMessage = 'No data found',
  emptyDescription,
  emptyAction,
  selectable = false,
  selectedKeys,
  onSelectionChange,
  onRowClick,
  clickableRows = false,
  getRowHref,
  stickyHeader = false,
  size = 'md',
  bordered = true,
  striped = false,
  renderMobileCard,
  expandable = false,
  renderExpandedContent,
  defaultExpandedKeys = [],
  rowClassName,
  sortKey,
  sortDirection: controlledSortDirection,
  onSortChange,
  className,
  ...props
}: DataTableProps<T>) {
  const [internalSortColumn, setSortColumn] = useState<string | null>(null)
  const [internalSortDirection, setSortDirection] = useState<DataTableSortDirection>('asc')
  const isSortControlled = sortKey !== undefined
  const sortColumn = isSortControlled ? sortKey : internalSortColumn
  const sortDirection = isSortControlled ? (controlledSortDirection ?? 'asc') : internalSortDirection
  const layout = useShellLayout()
  const [internalSelectedKeys, setInternalSelectedKeys] = useState<Set<string | number>>(
    selectedKeys || new Set(),
  )
  const [expandedKeys, setExpandedKeys] = useState<Set<string | number>>(
    new Set(defaultExpandedKeys),
  )

  useEffect(() => {
    if (selectedKeys !== undefined) setInternalSelectedKeys(selectedKeys)
  }, [selectedKeys])

  useEffect(() => {
    const availableKeys = new Set(data.map((row) => getRowKey(row)))
    setExpandedKeys((prev) => {
      const next = new Set<string | number>()
      prev.forEach((key) => {
        if (availableKeys.has(key)) next.add(key)
      })
      return next
    })
  }, [data, getRowKey])

  // Sort data. A controlled table shows the rows in the order the caller (the server) gave.
  const sortedData = isSortControlled ? data : [...data].sort((a, b) => {
    if (!sortColumn) return 0
    const column = columns.find((col) => col.key === sortColumn)
    if (!column) return 0
    if (column.sortFn) {
      return sortDirection === 'asc' ? column.sortFn(a, b) : column.sortFn(b, a)
    }
    const aValue = (a as Record<string, unknown>)[column.key]
    const bValue = (b as Record<string, unknown>)[column.key]
    if (aValue === bValue) return 0
    if (aValue == null) return 1
    if (bValue == null) return -1
    const result = aValue < bValue ? -1 : 1
    return sortDirection === 'asc' ? result : -result
  })

  const handleSort = (column: Column<T>) => {
    if (!column.sortable) return
    const nextDirection: DataTableSortDirection =
      sortColumn === column.key && sortDirection === 'asc' ? 'desc' : 'asc'
    if (!isSortControlled) {
      setSortColumn(column.key)
      setSortDirection(nextDirection)
    }
    onSortChange?.(column.key, nextDirection)
  }

  const handleSelectAll = (checked: boolean) => {
    const newSelection = checked
      ? new Set(data.map((row) => getRowKey(row)))
      : new Set<string | number>()
    setInternalSelectedKeys(newSelection)
    onSelectionChange?.(newSelection)
  }

  const handleSelectRow = (key: string | number, checked: boolean) => {
    const newSelection = new Set(internalSelectedKeys)
    if (checked) {
      newSelection.add(key)
    } else {
      newSelection.delete(key)
    }
    setInternalSelectedKeys(newSelection)
    onSelectionChange?.(newSelection)
  }

  // Matches the DS Table (src/ds/composites/Table.tsx): small uppercase muted headers on
  // surface-2, 13px cells. One table look across the app (plan decision A6).
  const sizeClasses = {
    sm: { cell: 'px-4 py-2 text-xs', header: 'px-4 py-2' },
    md: { cell: 'px-4 py-cell-y text-ui', header: 'px-4 py-2' },
    lg: { cell: 'px-6 py-3 text-sm', header: 'px-6 py-3' },
  }
  const headerText = 'text-xs font-medium uppercase tracking-wider text-text-muted'

  const toggleExpand = (key: string | number) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // Both views until the width is known (see useShellLayout), then only the matching one.
  const byLayout = (mobile: ReactNode, desktop: ReactNode) => {
    if (layout === 'mobile') return mobile
    if (layout === 'desktop') return desktop
    return (
      <>
        <div className="shell:hidden">{mobile}</div>
        <div className="max-shell:hidden">{desktop}</div>
      </>
    )
  }

  // Loading state: minimal centred spinner
  if (loading) {
    const loadingIndicator = (
      <div className="flex items-center justify-center py-12" role="status">
        <Spinner size="lg" />
        <span className="sr-only">Loading…</span>
      </div>
    )

    return (
      <div className={cn('w-full', className)} {...props}>
        {byLayout(
          loadingIndicator,
          <div className={cn('overflow-hidden rounded-lg bg-surface', bordered && 'border border-border shadow-xs')}>
            <table className="min-w-full divide-y divide-border">
              <thead className="bg-surface-2">
                <tr>
                  {selectable && (
                    <th scope="col" className={cn('text-left', sizeClasses[size].header)} />
                  )}
                  {expandable && renderExpandedContent && (
                    <th scope="col" className={cn(sizeClasses[size].header)} />
                  )}
                  {columns.map((column) => (
                    <th
                      scope="col"
                      key={column.key}
                      className={cn(
                        'text-left',
                        headerText,
                        sizeClasses[size].header,
                        column.align === 'center' && 'text-center',
                        column.align === 'right' && 'text-right',
                        column.className,
                      )}
                      style={{ width: column.width }}
                    >
                      {column.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border bg-surface">
                <tr>
                  <td
                    colSpan={
                      columns.length +
                      (selectable ? 1 : 0) +
                      (expandable && renderExpandedContent ? 1 : 0)
                    }
                  >
                    {loadingIndicator}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>,
        )}
      </div>
    )
  }

  // Empty state
  if (data.length === 0) {
    return (
      <div className={cn('w-full', className)} {...props}>
        <Empty title={emptyMessage} description={emptyDescription} action={emptyAction} />
      </div>
    )
  }

  // Mobile view
  const mobileView = (
      <div className="space-y-4">
        {sortedData.map((row) => {
          const key = getRowKey(row)
          const href = getRowHref?.(row) || undefined
          const isSelected = internalSelectedKeys.has(key)
          const isExpanded = expandedKeys.has(key)
          const mobileColumns = columns.filter((column) => !column.hideOnMobile)
          const [primaryColumn, ...secondaryColumns] = mobileColumns

          if (renderMobileCard) {
            return (
              <div
                key={key}
                data-row-link-row={href ? 'true' : undefined}
                className={cn(
                  (clickableRows || href) && 'cursor-pointer',
                  href && 'relative',
                  isSelected && 'rounded-lg ring-2 ring-primary',
                )}
                onClick={(event) => {
                  if (!clickableRows || !onRowClick) return
                  if (shouldIgnoreRowClick(event.target)) return
                  onRowClick(row)
                }}
              >
                {href && primaryColumn && (
                  // The custom card draws its own content; the link carries the first column as
                  // its (hidden) name and stretches over the card.
                  <RowLink href={href}>
                    <span className="sr-only">{primaryColumn.cell(row)}</span>
                  </RowLink>
                )}
                {renderMobileCard(row)}
              </div>
            )
          }

          return (
            <div
              key={key}
              className={cn(
                'rounded-lg border border-border bg-surface p-4 shadow-sm',
                (clickableRows || href) && 'cursor-pointer active:bg-surface-hover',
                href && 'relative',
                isSelected && 'ring-2 ring-primary',
              )}
              data-row-link-row={href ? 'true' : undefined}
              onClick={(event) => {
                if (!clickableRows || !onRowClick) return
                if (shouldIgnoreRowClick(event.target)) return
                onRowClick(row)
              }}
            >
              {selectable && (
                <div className="flex items-center justify-between" onClick={(e) => e.stopPropagation()}>
                  <Checkbox
                    label="Select"
                    checked={isSelected}
                    onChange={(checked) => {
                      handleSelectRow(key, checked)
                    }}
                  />
                </div>
              )}

              {primaryColumn && (
                <div className="border-b border-border pb-3">
                  <div className="text-meta font-semibold uppercase tracking-wide text-text-muted">
                    {primaryColumn.header}
                  </div>
                  <div className="mt-1 min-w-0 text-sm font-semibold text-text-strong">
                    {href ? <RowLink href={href}>{primaryColumn.cell(row)}</RowLink> : primaryColumn.cell(row)}
                  </div>
                </div>
              )}

              {secondaryColumns.length > 0 && (
                <dl className="mt-3 grid gap-2">
                  {secondaryColumns.map((column) => (
                    <div key={column.key} className="flex items-start justify-between gap-4">
                      <dt className="shrink-0 text-xs font-medium text-text-muted">{column.header}</dt>
                      <dd className="min-w-0 text-right text-sm text-text [&_*]:break-words">
                        {column.cell(row)}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}

              {expandable && renderExpandedContent && (
                <>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleExpand(key)
                    }}
                    className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline focus-visible:outline-hidden focus-visible:shadow-ring-inset"
                    aria-expanded={isExpanded}
                  >
                    <Icon name="chevronRight" size={16} className={cn('transition-transform duration-200', isExpanded && 'rotate-90')} />
                    {isExpanded ? 'Hide details' : 'View details'}
                  </button>
                  {isExpanded && (
                    <div className="mt-3 border-t border-border pt-3 text-sm text-text">
                      {renderExpandedContent(row)}
                    </div>
                  )}
                </>
              )}
            </div>
          )
        })}
      </div>
  )

  // Desktop view
  const desktopView = (
      <div className={cn('overflow-hidden rounded-lg bg-surface', bordered && 'border border-border shadow-xs')}>
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-border">
            <thead className={cn('bg-surface-2', stickyHeader && 'sticky top-0 z-10')}>
              <tr>
                {selectable && (
                  <th scope="col" className={cn('relative', sizeClasses[size].header)}>
                    <Checkbox
                      label="Select all"
                      checked={
                        data.length > 0 &&
                        data.every((row) => internalSelectedKeys.has(getRowKey(row)))
                      }
                      onChange={(checked) => handleSelectAll(checked)}
                    />
                  </th>
                )}
                {expandable && renderExpandedContent && (
                  <th scope="col" className={cn(sizeClasses[size].header, 'w-10')} />
                )}
                {columns.map((column) => {
                  const isSorted = sortColumn === column.key
                  const ariaSort = column.sortable
                    ? isSorted
                      ? sortDirection === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                    : undefined

                  return (
                    <th
                      key={column.key}
                      scope="col"
                      aria-sort={ariaSort}
                      className={cn(
                        headerText,
                        sizeClasses[size].header,
                        column.align === 'center' && 'text-center',
                        column.align === 'right' && 'text-right',
                        column.className,
                      )}
                      style={{ width: column.width }}
                    >
                      {column.sortable ? (
                        <button
                          type="button"
                          className={cn(
                            'flex w-full items-center gap-1 select-none rounded-sm hover:bg-surface-hover focus-visible:outline-hidden focus-visible:shadow-ring-inset',
                            column.align === 'center' && 'justify-center',
                            column.align === 'right' && 'justify-end',
                          )}
                          onClick={() => handleSort(column)}
                        >
                          {column.header}
                          <span className="flex flex-col" aria-hidden="true">
                            <Icon
                              name="chevronUp"
                              size={12}
                              className={cn(
                                '-mb-1',
                                isSorted && sortDirection === 'asc'
                                  ? 'text-text'
                                  : 'text-text-subtle',
                              )}
                            />
                            <Icon
                              name="chevronDown"
                              size={12}
                              className={cn(
                                '-mt-1',
                                isSorted && sortDirection === 'desc'
                                  ? 'text-text'
                                  : 'text-text-subtle',
                              )}
                            />
                          </span>
                        </button>
                      ) : (
                        <div
                          className={cn(
                            'flex items-center gap-1',
                            column.align === 'center' && 'justify-center',
                            column.align === 'right' && 'justify-end',
                          )}
                        >
                          {column.header}
                        </div>
                      )}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody
              className={cn(
                'divide-y divide-border bg-surface',
                striped && '[&>tr:nth-child(odd)]:bg-surface-2',
              )}
            >
              {sortedData.map((row) => {
                const key = getRowKey(row)
                const isSelected = internalSelectedKeys.has(key)
                const isExpanded = expandedKeys.has(key)
                const customRowClass = rowClassName?.(row)
                const href = getRowHref?.(row) || undefined

                return (
                  <Fragment key={key}>
                    <tr
                      data-row-link-row={href ? 'true' : undefined}
                      className={cn(
                        (clickableRows || href) && 'cursor-pointer hover:bg-surface-hover',
                        href && 'relative',
                        clickableRows && onRowClick && !href && 'focus-visible:outline-hidden focus-visible:shadow-ring-inset',
                        isSelected && 'bg-primary-soft',
                        customRowClass,
                      )}
                      tabIndex={clickableRows && onRowClick && !href ? 0 : undefined}
                      onClick={(event) => {
                        if (!clickableRows || !onRowClick) return
                        if (shouldIgnoreRowClick(event.target)) return
                        onRowClick(row)
                      }}
                      onKeyDown={(event) => {
                        if (!clickableRows || !onRowClick || event.target !== event.currentTarget) return
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        onRowClick(row)
                      }}
                    >
                      {selectable && (
                        // Above the row link's overlay, so a near miss on the box does not open the row.
                        <td className={cn('relative', href && 'z-10', sizeClasses[size].cell)} onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            label="Select"
                            checked={isSelected}
                            onChange={(checked) => {
                              handleSelectRow(key, checked)
                            }}
                          />
                        </td>
                      )}
                      {expandable && renderExpandedContent && (
                        <td className={cn(sizeClasses[size].cell, 'w-10')}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleExpand(key)
                            }}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-border-strong text-text-muted hover:bg-surface-hover focus-visible:outline-hidden focus-visible:shadow-ring-inset"
                            aria-expanded={isExpanded}
                          >
                            <Icon name="chevronRight" size={16} className={cn('transition-transform duration-200', isExpanded && 'rotate-90')} />
                          </button>
                        </td>
                      )}
                      {columns.map((column, columnIndex) => (
                        <td
                          key={column.key}
                          className={cn(
                            'text-text',
                            sizeClasses[size].cell,
                            column.align === 'center' && 'text-center',
                            column.align === 'right' && 'text-right',
                            column.className,
                          )}
                        >
                          {href && columnIndex === 0 ? (
                            <RowLink href={href}>{column.cell(row)}</RowLink>
                          ) : (
                            column.cell(row)
                          )}
                        </td>
                      ))}
                    </tr>
                    {expandable && renderExpandedContent && isExpanded && (
                      <tr className="bg-surface-2">
                        {selectable && <td />}
                        <td
                          colSpan={columns.length + (expandable ? 1 : 0)}
                          className="px-4 py-4 text-ui text-text"
                        >
                          {renderExpandedContent(row)}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
  )

  return (
    <div className={cn('w-full', className)} {...props}>
      {byLayout(mobileView, desktopView)}
    </div>
  )
}

DataTable.displayName = 'DataTable'
