import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { SignersStep } from '@/components/features/signing/uploaded/wizard/SignersStep'
import { removeRecipient } from '@/components/features/signing/uploaded/wizard/wizard-state'
import type { DraftField, DraftRecipient } from '@/lib/signing/uploads/types'
import { field, recipient } from './fixtures'

function Harness({
  initial,
  initialFields = [],
  onContinue = () => undefined,
}: {
  initial: DraftRecipient[]
  initialFields?: DraftField[]
  onContinue?: () => void
}) {
  const [recipients, setRecipients] = useState(initial)
  const [fields, setFields] = useState(initialFields)
  return (
    <>
      <SignersStep
        brand="staff"
        recipients={recipients}
        fields={fields}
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
})
