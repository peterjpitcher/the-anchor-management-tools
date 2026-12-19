import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const createBusinessContact = vi.fn()

vi.mock('@/app/actions/marketing-contacts', () => ({
  createBusinessContact: (...args: unknown[]) => createBusinessContact(...args),
}))

import { AddContactModal } from '@/app/(authenticated)/marketing/contacts/AddContactModal'

function renderModal(knownTags: Array<{ tag: string; count: number }> = []) {
  const onClose = vi.fn()
  const onAdded = vi.fn()
  render(<AddContactModal onClose={onClose} onAdded={onAdded} knownTags={knownTags} />)
  return { onClose, onAdded }
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(new RegExp(`^${label}`)), { target: { value } })
}

function submit() {
  fireEvent.click(screen.getByRole('button', { name: 'Create Contact' }))
}

beforeEach(() => {
  createBusinessContact.mockReset()
})

afterEach(cleanup)

describe('AddContactModal', () => {
  it('adds a business contact with the details entered', async () => {
    createBusinessContact.mockResolvedValue({
      success: true,
      data: { id: 'c1', email: 'jo@acme.co.uk' },
    })
    const { onAdded } = renderModal()

    fill('Email address', '  jo@acme.co.uk ')
    fill('Contact name', 'Jo Bloggs')
    fill('Company name', 'Acme Ltd')
    fill('Tags', 'local, office ,')
    submit()

    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1))
    expect(createBusinessContact).toHaveBeenCalledWith({
      email: 'jo@acme.co.uk',
      contactName: 'Jo Bloggs',
      companyName: 'Acme Ltd',
      jobTitle: null,
      tags: ['local', 'office'],
      notes: null,
    })
  })

  it('shows the failure and stays open when the contact cannot be saved', async () => {
    createBusinessContact.mockResolvedValue({ error: 'jo@acme.co.uk is already in your contacts' })
    const { onAdded, onClose } = renderModal()

    fill('Email address', 'jo@acme.co.uk')
    submit()

    expect(await screen.findByText('jo@acme.co.uk is already in your contacts')).toBeInTheDocument()
    expect(screen.getByText('Contact not added')).toBeInTheDocument()
    expect(onAdded).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows a failure when the server cannot be reached', async () => {
    createBusinessContact.mockRejectedValue(new Error('network down'))
    const { onAdded } = renderModal()

    fill('Email address', 'jo@acme.co.uk')
    submit()

    expect(await screen.findByText(/Could not reach the server/)).toBeInTheDocument()
    expect(onAdded).not.toHaveBeenCalled()
  })

  it('does not send an address that is missing or malformed', () => {
    renderModal()

    submit()
    expect(screen.getByText('Enter an email address.')).toBeInTheDocument()

    fill('Email address', 'not-an-email')
    submit()
    expect(screen.getByText(/Enter a valid email address/)).toBeInTheDocument()

    expect(createBusinessContact).not.toHaveBeenCalled()
  })

  it('warns, without blocking, when the address looks personal', () => {
    renderModal()

    fill('Email address', 'jo@gmail.com')

    expect(screen.getByText(/looks like a personal address/)).toBeInTheDocument()
  })

  it('is titled with the header button that opens it', () => {
    renderModal()
    expect(screen.getByRole('dialog', { name: 'New Contact' })).toBeInTheDocument()
  })

  it('offers existing tags matching the word being typed, and still takes a new one', async () => {
    createBusinessContact.mockResolvedValue({ success: true, data: { id: 'c1', email: 'jo@acme.co.uk' } })
    const { onAdded } = renderModal([
      { tag: 'christmas', count: 12 },
      { tag: 'corporate', count: 30 },
      { tag: 'local', count: 4 },
    ])

    fill('Email address', 'jo@acme.co.uk')
    fill('Tags', 'brand-new, chr')
    expect(screen.queryByRole('button', { name: 'Add tag corporate' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add tag christmas' }))
    expect(screen.getByLabelText(/^Tags/)).toHaveValue('brand-new, christmas, ')
    // A tag already chosen is not offered again.
    expect(screen.queryByRole('button', { name: 'Add tag christmas' })).not.toBeInTheDocument()

    submit()
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1))
    expect(createBusinessContact).toHaveBeenCalledWith(expect.objectContaining({ tags: ['brand-new', 'christmas'] }))
  })

  it('says inline which tag is too long rather than sending it', () => {
    renderModal()
    fill('Email address', 'jo@acme.co.uk')
    fill('Tags', 'x'.repeat(81))
    submit()
    expect(screen.getByText(/is too long/)).toBeInTheDocument()
    expect(createBusinessContact).not.toHaveBeenCalled()
  })
})
