import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }))
vi.mock('@/ds', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/ds')>()), toast }))

const actions = vi.hoisted(() => ({
  createTimeEntry: vi.fn(),
  createMileageEntry: vi.fn(),
  createOneOffCharge: vi.fn(),
  updateEntry: vi.fn(),
  deleteEntry: vi.fn(),
}))
vi.mock('@/app/actions/oj-projects/entries', () => actions)

import { EntryDeleteDialog, EntryFormModal } from '@/app/(authenticated)/oj-projects/_components/EntryFormModal'

const vendors = [
  { id: 'vendor-1', name: 'Alpha Ltd' },
  { id: 'vendor-2', name: 'Bravo Ltd' },
]

function invoicedEntry(invoiceStatus: string) {
  return {
    id: 'entry-1',
    entry_type: 'time',
    vendor_id: 'vendor-1',
    project_id: null,
    project: null,
    entry_date: '2026-10-10',
    duration_minutes_raw: 60,
    duration_minutes_rounded: 60,
    status: 'billed',
    billable: true,
    invoice_id: 'invoice-1',
    invoice: { id: 'invoice-1', invoice_number: 'INV-123', status: invoiceStatus },
  }
}

function renderModal(entry: any, onSaved = vi.fn()) {
  render(
    <EntryFormModal
      open
      onClose={vi.fn()}
      entry={entry}
      vendors={vendors}
      projects={[]}
      workTypes={[]}
      formId="test-entry-form"
      onSaved={onSaved}
    />
  )
  return onSaved
}

function submit() {
  fireEvent.submit(document.getElementById('test-entry-form')!)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('EntryFormModal', () => {
  it('locks the client of an invoiced entry', () => {
    renderModal(invoicedEntry('draft'))
    const clientSelect = screen.getByDisplayValue('Alpha Ltd') as HTMLSelectElement
    expect(clientSelect.disabled).toBe(true)
  })

  it('asks before a save that would void a sent invoice, and only then sends the confirmation', async () => {
    actions.updateEntry.mockResolvedValue({ success: true, entry: {} })
    const onSaved = renderModal(invoicedEntry('sent'))

    submit()
    expect(await screen.findByText(/Invoice INV-123 has already been sent/)).toBeTruthy()
    expect(actions.updateEntry).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Void and replace' }))
    await waitFor(() => expect(actions.updateEntry).toHaveBeenCalledTimes(1))
    const fd = actions.updateEntry.mock.calls[0][0] as FormData
    expect(fd.get('confirm_invoice_replacement')).toBe('true')
    expect(fd.get('reprice')).toBeNull()
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })

  it('saves a draft-invoice entry without asking, keeping the logged rates', async () => {
    actions.updateEntry.mockResolvedValue({ success: true, entry: {} })
    renderModal(invoicedEntry('draft'))

    submit()
    await waitFor(() => expect(actions.updateEntry).toHaveBeenCalledTimes(1))
    const fd = actions.updateEntry.mock.calls[0][0] as FormData
    expect(fd.get('confirm_invoice_replacement')).toBeNull()
    expect(fd.get('reprice')).toBeNull()
  })

  it('reprices only when asked', async () => {
    actions.updateEntry.mockResolvedValue({ success: true, entry: {} })
    renderModal({ ...invoicedEntry('draft'), status: 'unbilled', invoice: null, invoice_id: null })

    fireEvent.click(screen.getByLabelText("Reprice at the client's current rates"))
    submit()
    await waitFor(() => expect(actions.updateEntry).toHaveBeenCalledTimes(1))
    expect((actions.updateEntry.mock.calls[0][0] as FormData).get('reprice')).toBe('true')
  })
})

describe('EntryDeleteDialog', () => {
  it('says a sent invoice will be voided and passes the confirmation', async () => {
    actions.deleteEntry.mockResolvedValue({ success: true })
    const onDeleted = vi.fn()
    render(<EntryDeleteDialog entry={invoicedEntry('sent')} onClose={vi.fn()} onDeleted={onDeleted} />)

    expect(screen.getByText(/INV-123 has already been sent, so it will be voided/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete, void and replace' }))
    await waitFor(() => expect(onDeleted).toHaveBeenCalled())
    expect((actions.deleteEntry.mock.calls[0][0] as FormData).get('confirm_invoice_replacement')).toBe('true')
  })
})
