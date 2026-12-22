import { describe, expect, it, vi } from 'vitest'
import type React from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Table, TableBody, TableCell, TableHead, TableHeader, TablePagination, TableRow } from './Table'
import type { TableSortDirection } from './Table'

function renderHeader(sortDirection: TableSortDirection, onSort = vi.fn(), className?: string) {
  render(
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead sortable sortDirection={sortDirection} onSort={onSort} className={className}>
            Date
          </TableHead>
          <TableHead>Notes</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableCell>1 Sep</TableCell>
          <TableCell>Quiet</TableCell>
        </TableRow>
      </TableBody>
    </Table>,
  )
  return onSort
}

describe('TableHead', () => {
  it('renders a sortable header as a real button inside the <th>', async () => {
    const user = userEvent.setup()
    const onSort = renderHeader(null)

    const header = screen.getByRole('columnheader', { name: 'Date' })
    const button = within(header).getByRole('button', { name: 'Date' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveClass('focus-visible:outline-hidden', 'focus-visible:shadow-ring-inset')

    // Reachable and usable from the keyboard.
    await user.tab()
    expect(button).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onSort).toHaveBeenCalledTimes(1)

    await user.click(button)
    expect(onSort).toHaveBeenCalledTimes(2)
  })

  it.each([
    [null, 'none'],
    ['asc', 'ascending'],
    ['desc', 'descending'],
  ] as const)('sets aria-sort for direction %s', (direction, expected) => {
    renderHeader(direction)

    expect(screen.getByRole('columnheader', { name: 'Date' })).toHaveAttribute('aria-sort', expected)
  })

  it('shows the direction icon only for the sorted column', () => {
    renderHeader('asc')
    const sorted = screen.getByRole('button', { name: 'Date' })
    expect(sorted.querySelector('svg')).not.toBeNull()
  })

  it('keeps a placeholder instead of an icon while unsorted, so the header does not shift', () => {
    renderHeader(null)
    const button = screen.getByRole('button', { name: 'Date' })
    expect(button.querySelector('svg')).toBeNull()
    expect(button.querySelector('span.w-3')).not.toBeNull()
  })

  it('lets a caller class on the <th> colour the button, as the receipts list does', () => {
    renderHeader('desc', vi.fn(), 'text-primary')

    const header = screen.getByRole('columnheader', { name: 'Date' })
    expect(header).toHaveClass('text-primary')
    expect(within(header).getByRole('button')).not.toHaveClass('text-text-muted')
  })

  it('gives a sortable header exactly one button, and one press sorts once', () => {
    // Callers pass plain text: the header draws its own button, so buttons never nest.
    const onSort = renderHeader('asc')

    const header = screen.getByRole('columnheader', { name: 'Date' })
    expect(header).toHaveAttribute('aria-sort', 'ascending')
    const buttons = within(header).getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0].querySelector('button')).toBeNull()

    buttons[0].click()
    expect(onSort).toHaveBeenCalledTimes(1)
  })

  it('leaves a plain header without a button or aria-sort', () => {
    renderHeader(null)

    const header = screen.getByRole('columnheader', { name: 'Notes' })
    expect(header).not.toHaveAttribute('aria-sort')
    expect(within(header).queryByRole('button')).toBeNull()
  })
})

describe('TablePagination', () => {
  it('names the previous and next buttons, which show only an arrow', async () => {
    const user = userEvent.setup()
    const onPageChange = vi.fn()
    render(<TablePagination page={2} totalPages={3} onPageChange={onPageChange} />)

    await user.click(screen.getByRole('button', { name: 'Previous page' }))
    expect(onPageChange).toHaveBeenLastCalledWith(1)

    await user.click(screen.getByRole('button', { name: 'Next page' }))
    expect(onPageChange).toHaveBeenLastCalledWith(3)
  })

  it('disables Previous on the first page and Next on the last', () => {
    const { rerender } = render(<TablePagination page={1} totalPages={2} onPageChange={() => {}} />)
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled()

    rerender(<TablePagination page={2} totalPages={2} onPageChange={() => {}} />)
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
  })
})

describe('TableRow href', () => {
  function renderLinkedRow(cells: React.ReactNode) {
    render(
      <Table>
        <TableBody>
          <TableRow href="/invoices/inv-1">{cells}</TableRow>
        </TableBody>
      </Table>,
    )
    return screen.getByRole('row')
  }

  it('renders the first cell as a real link that the row marks for stretching', () => {
    const row = renderLinkedRow(
      <>
        <TableCell>INV-001</TableCell>
        <TableCell>Acme</TableCell>
      </>,
    )
    const link = within(row).getByRole('link', { name: 'INV-001' })
    expect(link).toHaveAttribute('href', '/invoices/inv-1')
    expect(link).toHaveAttribute('data-row-link', 'true')
    expect(row).toHaveAttribute('data-row-link-row', 'true')
    expect(row).toHaveClass('relative')
    // Only one link: the second cell stays plain text.
    expect(within(row).getAllByRole('link')).toHaveLength(1)
    // A link row is reached through its link, not as a focusable row.
    expect(row).not.toHaveAttribute('tabindex')
  })

  it('puts the link on the cell marked rowLink, skipping a checkbox cell', () => {
    const row = renderLinkedRow(
      <>
        <TableCell><input type="checkbox" aria-label="Select" /></TableCell>
        <TableCell rowLink>Quiz Night</TableCell>
      </>,
    )
    expect(within(row).getByRole('link', { name: 'Quiz Night' })).toHaveAttribute('href', '/invoices/inv-1')
  })
})

describe('TableRow onClick', () => {
  function renderClickRow(onClick: () => void) {
    render(
      <Table>
        <TableBody>
          <TableRow onClick={onClick}>
            <TableCell>Dish</TableCell>
            <TableCell>
              <button type="button">Delete</button>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    )
    return screen.getByRole('row')
  }

  it('ignores clicks on controls inside the row', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    renderClickRow(onClick)

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onClick).not.toHaveBeenCalled()

    await user.click(screen.getByText('Dish'))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('can be reached and pressed from the keyboard', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const row = renderClickRow(onClick)

    await user.tab()
    expect(row).toHaveFocus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onClick).toHaveBeenCalledTimes(2)
  })
})
