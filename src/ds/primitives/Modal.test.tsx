import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Modal } from './Modal'

describe('Modal', () => {
  it('shows the description under the title and names it as the dialog description', () => {
    render(
      <Modal open onClose={() => undefined} title="Delete Role" description="Staff with this role lose its permissions.">
        <p>Body</p>
      </Modal>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Delete Role' })
    expect(dialog).toHaveAccessibleDescription('Staff with this role lose its permissions.')

    const description = screen.getByText('Staff with this role lose its permissions.')
    expect(description.tagName).toBe('P')
    expect(description).toHaveClass('text-sm', 'text-text-muted')
    // Under the title, in the header, not in the body.
    expect(description.previousElementSibling).toHaveTextContent('Delete Role')
  })

  it('puts a node description in a div, so it may hold its own blocks', () => {
    render(
      <Modal open onClose={() => undefined} title="Import" description={<span>Two steps</span>}>
        <p>Body</p>
      </Modal>,
    )

    expect(screen.getByText('Two steps').parentElement?.tagName).toBe('DIV')
    expect(screen.getByRole('dialog', { name: 'Import' })).toHaveAccessibleDescription('Two steps')
  })

  it('has no description when none is given', () => {
    render(
      <Modal open onClose={() => undefined} title="Edit Note">
        <p>Body</p>
      </Modal>,
    )

    expect(screen.getByRole('dialog', { name: 'Edit Note' })).not.toHaveAttribute('aria-describedby')
  })
})

describe('Modal close button', () => {
  it('shows a close button on phones only by default, last in the tab order, that closes', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="New Vendor">
        <input aria-label="Name" />
      </Modal>,
    )
    const close = screen.getByRole('button', { name: 'Close dialog' })
    expect(close).toHaveClass('sm:hidden')
    // After the body, so the dialog still opens on its first field.
    expect(screen.getByRole('textbox', { name: 'Name' }).compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(close)
    expect(onClose).toHaveBeenCalled()
  })

  it('shows it everywhere with closeButton, and never with closeButton={false}', () => {
    const { rerender } = render(
      <Modal open onClose={() => undefined} title="Import" closeButton>
        <p>Body</p>
      </Modal>,
    )
    expect(screen.getByRole('button', { name: 'Close dialog' })).not.toHaveClass('sm:hidden')

    rerender(
      <Modal open onClose={() => undefined} title="Import" closeButton={false}>
        <p>Body</p>
      </Modal>,
    )
    expect(screen.queryByRole('button', { name: 'Close dialog' })).toBeNull()
  })
})
