'use client'

import { TablePagination } from '@/ds'

import { useListNavigate } from './ListTransition'

export interface UrlTablePaginationProps {
  /** The page the server rendered, counting from 1. */
  page: number
  totalPages: number
  totalItems: number
  pageSize: number
  /** The list's path, such as /marketing. */
  path: string
  /** The filters in force, kept on every page so paging never drops a search. */
  query: Record<string, string>
}

/**
 * The DS pager for a server-rendered list whose page lives in the URL (`?page=`). Changing page
 * navigates to the same filters with the new page number, and the server renders it. Inside a
 * `ListTransition`, the rows on screen dim while the next page loads.
 */
export function UrlTablePagination({
  page,
  totalPages,
  totalItems,
  pageSize,
  path,
  query,
}: UrlTablePaginationProps): React.JSX.Element {
  const navigate = useListNavigate()

  return (
    <TablePagination
      page={page}
      totalPages={totalPages}
      totalItems={totalItems}
      pageSize={pageSize}
      onPageChange={(nextPage) => {
        const params = new URLSearchParams(query)
        params.set('page', String(nextPage))
        navigate(`${path}?${params.toString()}`)
      }}
    />
  )
}
