import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CustomerImport, validateCustomerRows } from '@/components/features/customers/CustomerImport'

// The CSV input was display:none inside a label, so only a mouse could open it
// (accessibility review, 18 Sep 2026). The picker is now a DS FileButton: a real button the
// keyboard reaches, which opens the hidden file input.
describe('CustomerImport upload', () => {
  it('can be reached with the Tab key and opens the file picker from the keyboard', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <CustomerImport onImportComplete={vi.fn()} onCancel={vi.fn()} existingCustomers={[]} />
    )

    const upload = screen.getByRole('button', { name: 'Upload CSV' })
    for (let i = 0; i < 5 && document.activeElement !== upload; i++) {
      await user.tab()
    }
    expect(upload).toHaveFocus()

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).toHaveAttribute('accept', '.csv')
    const openPicker = vi.spyOn(fileInput, 'click')
    await user.keyboard('{Enter}')
    expect(openPicker).toHaveBeenCalledTimes(1)
  })

  it('keeps Download Template next to the upload button, with the upload as the primary action', () => {
    render(<CustomerImport onImportComplete={vi.fn()} onCancel={vi.fn()} existingCustomers={[]} />)

    expect(screen.getByRole('button', { name: 'Download Template' })).toBeInTheDocument()
    // The hand-built label it replaced was styled as a primary button; keep that look.
    expect(screen.getByRole('button', { name: 'Upload CSV' })).toHaveClass('bg-primary')
  })
})

describe('CustomerImport preview and result', () => {
  it('flags in-file duplicates once per phone however it is written, and keys rows by position', () => {
    const rows = validateCustomerRows([
      { first_name: 'Ann', mobile_number: '07700 900123' },
      { first_name: 'Bob', mobile_number: '+447700900123' },
      { first_name: '', mobile_number: 'not a phone' },
      { first_name: 'Cat', mobile_number: '07700900456', email: 'bad-email' },
      { first_name: 'Dan', mobile_number: '07700900789' },
    ])

    expect(rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4, 5])
    expect(rows[0].errors).toEqual(['Duplicate mobile number within this file'])
    expect(rows[1].isDuplicate).toBe(true)
    expect(rows[2].errors).toEqual(['First name is required', 'Invalid phone number format'])
    expect(rows[2].rawMobile).toBe('not a phone')
    expect(rows[3].errors).toEqual(['Invalid email address'])
    expect(rows[4].isValid).toBe(true)
  })

  it('shows row errors as text and the server counts after the import', async () => {
    const onImportComplete = vi.fn().mockResolvedValue({
      success: true, created: 1, skipped: 1, skippedExisting: 1, skippedDuplicateInFile: 0, skippedInvalid: 0,
    })
    const onFinished = vi.fn()
    const { container } = render(
      <CustomerImport onImportComplete={onImportComplete} onCancel={vi.fn()} onFinished={onFinished} />
    )
    const file = new File(
      ['first_name,last_name,email,mobile_number\nAnn,A,,07700900123\nBob,B,,07700900456\n,C,,07700900789\n'],
      'customers.csv',
      { type: 'text/csv' }
    )
    fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } })

    expect((await screen.findAllByText('First name is required')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 Customers' }))

    expect(await screen.findByText('Imported 1 customer')).toBeInTheDocument()
    expect(screen.getByText('1 customer already on record')).toBeInTheDocument()
    expect(screen.getByText('1 row flagged in the preview and not sent')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View Customers' }))
    await waitFor(() => expect(onFinished).toHaveBeenCalled())
  })
})
