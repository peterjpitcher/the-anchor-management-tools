import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
const contactsMock = vi.hoisted(() => vi.fn())
vi.mock('@/app/actions/signing-upload-client', () => ({
  listClientsForSigning: vi.fn(),
  getClientContactsForSigning: contactsMock,
  listUploadedDocumentsForClient: vi.fn(),
}))
import { SignersStep } from '@/components/features/signing/uploaded/wizard/SignersStep'
import { removeRecipient } from '@/components/features/signing/uploaded/wizard/wizard-state'
import type { DraftField, DraftRecipient } from '@/lib/signing/uploads/types'
import { field, recipient } from './fixtures'

function Harness({
  initial,
  initialFields = [],
  onContinue = () => undefined,
  vendorId = null,
}: {
  initial: DraftRecipient[]
  initialFields?: DraftField[]
  onContinue?: () => void
  vendorId?: string | null
}) {
  const [recipients, setRecipients] = useState(initial)
  const [fields, setFields] = useState(initialFields)
  return (
    <>
      <SignersStep
        brand="staff"
        recipients={recipients}
        fields={fields}
        vendorId={vendorId}
        onChange={setRecipients}
        onRemove={(key) => {
          const next = removeRecipient(recipients, fields, key)
          setRecipients(next.recipients)
          setFields(next.fields)
        }}
        onBack={() => undefined}
        onContinue={onContinue}
      />
      <output data-testid="field-count">{fields.length}</output>
    </>
  )
}

describe('SignersStep', () => {
  it('shows the owner first and fixed', () => {
    render(<Harness initial={[]} />)
    expect(screen.getByText('You, for Orange Jelly')).toBeInTheDocument()
  })

  it('adds and removes a signer', () => {
    render(<Harness initial={[recipient('a', { order: 1 })]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Another Signer' }))
    expect(screen.getByText('Signer 2')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove/ })[1])
    expect(screen.queryByText('Signer 2')).not.toBeInTheDocument()
  })

  it('stops at six people', () => {
    const six = Array.from({ length: 6 }, (_, i) => recipient(`p${i}`, { order: i + 1 }))
    render(<Harness initial={six} />)
    expect(screen.getByRole('button', { name: 'Add Another Signer' })).toBeDisabled()
    expect(screen.getByText('You can add up to 6 people.')).toBeInTheDocument()
  })

  it('asks for a company name only when signing for a company, and requires it', () => {
    const onContinue = vi.fn()
    render(<Harness initial={[recipient('a')]} onContinue={onContinue} />)
    expect(screen.queryByLabelText(/Company name/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'For a company' }))
    expect(screen.getByLabelText(/Company name/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(screen.getByText('Enter the company name.')).toBeInTheDocument()
    expect(onContinue).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(/Company name/), { target: { value: 'Acme Ltd' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onContinue).toHaveBeenCalledTimes(1)
  })

  it('defaults to a private individual', () => {
    render(<Harness initial={[recipient('a')]} />)
    expect(screen.getByRole('radio', { name: 'Private individual' })).toHaveAttribute('aria-checked', 'true')
  })

  it('refuses a duplicate email address', () => {
    render(
      <Harness
        initial={[recipient('a', { email: 'same@example.com', order: 1 }), recipient('b', { email: 'same@example.com', order: 2 })]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(screen.getByText('Another person already uses this email address.')).toBeInTheDocument()
  })

  it('refuses a badly shaped email address and a missing name', () => {
    const onContinue = vi.fn()
    render(<Harness initial={[recipient('a', { name: '', email: 'nope' })]} onContinue={onContinue} />)
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(screen.getByText('Enter their full name.')).toBeInTheDocument()
    expect(screen.getByText('This does not look like an email address.')).toBeInTheDocument()
    expect(onContinue).not.toHaveBeenCalled()
  })

  it('removes a person and their fields only after a confirm', () => {
    render(<Harness initial={[recipient('a', { name: 'Sam' })]} initialFields={[field('f1', { recipientKey: 'a' }), field('f2', { recipientKey: 'a' })]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sam' }))
    expect(screen.getByTestId('field-count')).toHaveTextContent('2')
    expect(screen.getByText(/Sam has 2 fields/)).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    expect(screen.getByTestId('field-count')).toHaveTextContent('0')
    expect(screen.queryByText('Signer 1')).not.toBeInTheDocument()
  })

  it('keeps the person and fields when the confirm is cancelled', () => {
    render(<Harness initial={[recipient('a', { name: 'Sam' })]} initialFields={[field('f1', { recipientKey: 'a' })]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sam' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByTestId('field-count')).toHaveTextContent('1')
    expect(screen.getByText('Signer 1')).toBeInTheDocument()
  })

  describe('with a linked client', () => {
    const contacts = [
      { id: 'c1', name: 'Pat Primary', email: 'pat@client.test', role: 'Director', isPrimary: true },
      { id: 'c2', name: null, email: 'accounts@client.test', role: null, isPrimary: false },
    ]

    beforeEach(() => {
      contactsMock.mockReset()
      contactsMock.mockResolvedValue({ success: true, data: contacts })
    })

    it('does not ask for contacts, or show a picker, when no client is linked', () => {
      render(<Harness initial={[recipient('a', { order: 1 })]} />)
      expect(contactsMock).not.toHaveBeenCalled()
      expect(screen.queryByLabelText('Pick From Client Contacts')).not.toBeInTheDocument()
    })

    it('fills the name and email of the signer from the picked contact', async () => {
      render(<Harness vendorId="v1" initial={[recipient('a', { order: 1, name: '', email: '' })]} />)
      expect(contactsMock).toHaveBeenCalledWith('v1')
      const picker = await screen.findByLabelText('Pick From Client Contacts')
      fireEvent.change(picker, { target: { value: 'c1' } })
      expect(screen.getByLabelText(/Full name/)).toHaveValue('Pat Primary')
      expect(screen.getByLabelText(/Email address/)).toHaveValue('pat@client.test')
    })

    it('keeps the typed name when the contact has none, and still takes the email', async () => {
      render(<Harness vendorId="v1" initial={[recipient('a', { order: 1, name: 'Typed Name', email: '' })]} />)
      fireEvent.change(await screen.findByLabelText('Pick From Client Contacts'), { target: { value: 'c2' } })
      expect(screen.getByLabelText(/Full name/)).toHaveValue('Typed Name')
      expect(screen.getByLabelText(/Email address/)).toHaveValue('accounts@client.test')
    })

    it('still lets the signer be typed by hand, and typing an email unlinks the contact', async () => {
      render(<Harness vendorId="v1" initial={[recipient('a', { order: 1, name: '', email: '' })]} />)
      const picker = await screen.findByLabelText('Pick From Client Contacts')
      fireEvent.change(picker, { target: { value: 'c1' } })
      fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: 'someone@else.test' } })
      expect(screen.getByLabelText(/Email address/)).toHaveValue('someone@else.test')
      expect(screen.getByLabelText('Pick From Client Contacts')).toHaveValue('')
    })

    it('says so when the contacts could not be loaded, and typing still works', async () => {
      contactsMock.mockResolvedValue({ success: false, error: 'boom' })
      render(<Harness vendorId="v1" initial={[recipient('a', { order: 1 })]} />)
      expect(await screen.findByText(/contacts for this client could not be loaded/)).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByLabelText('Pick From Client Contacts')).not.toBeInTheDocument())
      fireEvent.change(screen.getByLabelText(/Full name/), { target: { value: 'Typed' } })
      expect(screen.getByLabelText(/Full name/)).toHaveValue('Typed')
    })
  })
})
