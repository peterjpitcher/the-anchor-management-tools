import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const setContactEligibility = vi.hoisted(() => vi.fn())
const setContactEligibilityBulk = vi.hoisted(() => vi.fn())
const importBusinessContacts = vi.hoisted(() => vi.fn())
const findExistingBusinessContactEmails = vi.hoisted(() => vi.fn())

vi.mock('@/app/actions/marketing-contacts', () => ({
  setContactEligibility,
  setContactEligibilityBulk,
  importBusinessContacts,
}))
vi.mock('@/app/actions/marketing-contact-dedupe', () => ({ findExistingBusinessContactEmails }))

import { EligibilityModal } from '@/app/(authenticated)/marketing/contacts/EligibilityModal'
import { ImportModal } from '@/app/(authenticated)/marketing/contacts/ImportModal'
import type { BusinessContact } from '@/types/marketing'

function contact(id: string, email: string): BusinessContact {
  return {
    id,
    email,
    companyName: 'Acme Ltd',
    contactName: null,
    jobTitle: null,
    tags: [],
    isFreemail: false,
    eligibilityStatus: 'pending_review',
    subscriberType: 'unknown',
    marketingBasis: null,
    basisEvidence: null,
    eligibilityNote: null,
  } as unknown as BusinessContact
}

const A = contact('00000000-0000-4000-8000-00000000000a', 'a@acme.test')
const B = contact('00000000-0000-4000-8000-00000000000b', 'b@acme.test')

beforeEach(() => {
  vi.resetAllMocks()
})
afterEach(cleanup)

describe('EligibilityModal in bulk', () => {
  function renderBulk() {
    const onClose = vi.fn()
    const onSaved = vi.fn()
    render(<EligibilityModal contacts={[A, B]} onClose={onClose} onSaved={onSaved} />)
    return { onClose, onSaved }
  }
  const save = () => fireEvent.click(screen.getByRole('button', { name: /^Save for 2 Contacts$|^Try Again/ }))

  it('starts with no decision chosen and asks for one before saving', () => {
    renderBulk()
    expect(screen.getByLabelText('Can we email them?')).toHaveValue('')
    save()
    expect(screen.getByText('Choose whether we can email them.')).toBeInTheDocument()
    expect(setContactEligibilityBulk).not.toHaveBeenCalled()
  })

  it('needs a lawful basis and evidence before marking anyone eligible', () => {
    renderBulk()
    fireEvent.change(screen.getByLabelText('Can we email them?'), { target: { value: 'eligible' } })
    save()
    expect(screen.getByText('Choose the lawful basis for emailing them.')).toBeInTheDocument()
    expect(screen.getByText('Say where the address came from and how you checked.')).toBeInTheDocument()
    expect(setContactEligibilityBulk).not.toHaveBeenCalled()
  })

  it('stays open and lists each contact that could not be saved, then retries only those', async () => {
    setContactEligibilityBulk.mockResolvedValueOnce({
      success: true,
      data: { updated: 1, failures: [{ id: B.id, error: 'Contact not found' }] },
    })
    const { onSaved } = renderBulk()
    fireEvent.change(screen.getByLabelText('Can we email them?'), { target: { value: 'eligible' } })
    fireEvent.change(screen.getByLabelText(/On what basis/), { target: { value: 'legitimate_interest' } })
    fireEvent.change(screen.getByLabelText(/Evidence/), { target: { value: 'Companies House 123' } })
    save()

    const failures = await screen.findByText('1 could not be saved, 1 saved')
    expect(within(failures.closest('[role="alert"]') as HTMLElement).getByText('b@acme.test')).toBeInTheDocument()
    expect(onSaved).not.toHaveBeenCalled()

    setContactEligibility.mockResolvedValueOnce({ success: true, data: B })
    fireEvent.click(screen.getByRole('button', { name: 'Try Again for 1 Contact' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(setContactEligibility).toHaveBeenCalledWith(B.id, expect.objectContaining({ eligibilityStatus: 'eligible' }))
  })
})

describe('ImportModal', () => {
  async function chooseFile(csv: string) {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([csv], 'contacts.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [file] } })
  }

  it('flags addresses already on the list with one server check', async () => {
    findExistingBusinessContactEmails.mockResolvedValue({ success: true, data: ['old@acme.test'] })
    render(<ImportModal onClose={vi.fn()} onImported={vi.fn()} />)

    await chooseFile('email,company_name\nOld@Acme.test,Acme\nnew@acme.test,Acme\nnot-an-email,Acme\n')

    expect(await screen.findByText('1 already on the list')).toBeInTheDocument()
    expect(findExistingBusinessContactEmails).toHaveBeenCalledTimes(1)
    expect(findExistingBusinessContactEmails).toHaveBeenCalledWith(['old@acme.test', 'new@acme.test'])
  })

  it('says when the duplicate check failed rather than silently marking nothing', async () => {
    findExistingBusinessContactEmails.mockResolvedValue({ error: 'Insufficient permissions' })
    render(<ImportModal onClose={vi.fn()} onImported={vi.fn()} />)

    await chooseFile('email\nnew@acme.test\n')

    expect(await screen.findByText('Could not check for existing contacts')).toBeInTheDocument()
  })

  it('refreshes the list behind it however the finished import is closed', async () => {
    findExistingBusinessContactEmails.mockResolvedValue({ success: true, data: [] })
    importBusinessContacts.mockResolvedValue({
      success: true,
      data: { imported: 1, skipped: 0, flaggedFreemail: 0, batchId: 'b1', rows: [] },
    })
    const onClose = vi.fn()
    const onImported = vi.fn()
    render(<ImportModal onClose={onClose} onImported={onImported} />)

    await chooseFile('email\nnew@acme.test\n')
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 Contact' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))

    expect(onImported).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })
})
