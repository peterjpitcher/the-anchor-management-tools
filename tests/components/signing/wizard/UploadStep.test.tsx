import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { draft } from './fixtures'

const request = vi.fn()
const confirm = vi.fn()
const update = vi.fn()
const uploadToSignedUrl = vi.fn()
const order: string[] = []

vi.mock('@/app/actions/signing-uploads', () => ({
  requestDraftFileUpload: (...args: unknown[]) => request(...args),
  confirmDraftFileUpload: (...args: unknown[]) => confirm(...args),
  updateDraftDetails: (...args: unknown[]) => update(...args),
}))
const clients = vi.fn()
vi.mock('@/app/actions/signing-upload-client', () => ({
  listClientsForSigning: (...args: unknown[]) => clients(...args),
  getClientContactsForSigning: vi.fn(async () => ({ success: true, data: [] })),
  listUploadedDocumentsForClient: vi.fn(),
}))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ storage: { from: () => ({ uploadToSignedUrl: (...args: unknown[]) => uploadToSignedUrl(...args) }) } }),
}))

import { UploadStep } from '@/components/features/signing/uploaded/wizard/UploadStep'

function pdf(name = 'contract.pdf', size = 1000): File {
  const file = new File(['%PDF-1.7'], name, { type: 'application/pdf' })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

function pick(file: File): void {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [file] } })
}

function setup(over: Partial<React.ComponentProps<typeof UploadStep>> = {}) {
  const props = {
    draft: draft({ originalPdfPath: null, originalSha256: null, pageCount: null, pages: [] }),
    fieldCount: 0,
    onFileReplaced: vi.fn(),
    onDetailsSaved: vi.fn(),
    onStale: vi.fn(),
    onContinue: vi.fn(),
    ...over,
  }
  render(<UploadStep {...props} />)
  return props
}

beforeEach(() => {
  vi.clearAllMocks()
  clients.mockResolvedValue({ success: true, data: [{ id: 'v1', name: 'Acme Ltd' }] })
  order.length = 0
  request.mockImplementation(async () => {
    order.push('request')
    return { success: true, data: { uploadId: 'u2', path: 'signing_upload/draft-1/u2/uploaded.pdf', token: 'tok' } }
  })
  uploadToSignedUrl.mockImplementation(async () => {
    order.push('storage')
    return { data: {}, error: null }
  })
  confirm.mockImplementation(async () => {
    order.push('confirm')
    return { success: true, data: { draft: draft() } }
  })
})

describe('UploadStep', () => {
  it('refuses a file that is not a PDF without calling the server', async () => {
    setup()
    pick(new File(['hello'], 'notes.txt', { type: 'text/plain' }))
    expect(await screen.findByText(/This file is not a PDF/)).toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()
  })

  it('refuses a file over 20 MB without calling the server', async () => {
    setup()
    pick(pdf('big.pdf', 21 * 1024 * 1024))
    expect(await screen.findByText(/larger than 20 MB/)).toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()
  })

  it('asks for a place, sends the file to storage, then confirms, in that order', async () => {
    const props = setup()
    const file = pdf()
    pick(file)
    await waitFor(() => expect(props.onFileReplaced).toHaveBeenCalledTimes(1))
    expect(order).toEqual(['request', 'storage', 'confirm'])
    expect(request).toHaveBeenCalledWith({ draftId: 'draft-1', fileName: 'contract.pdf', fileSize: 1000 })
    expect(uploadToSignedUrl).toHaveBeenCalledWith('signing_upload/draft-1/u2/uploaded.pdf', 'tok', file, {
      upsert: false,
      contentType: 'application/pdf',
    })
    expect(confirm).toHaveBeenCalledWith({ draftId: 'draft-1', uploadId: 'u2' })
  })

  it('shows its own message when the first call fails and changes nothing', async () => {
    request.mockResolvedValue({ error: 'Not allowed.', code: 'forbidden' })
    const props = setup()
    pick(pdf())
    expect(await screen.findByText(/Not allowed\./)).toBeInTheDocument()
    expect(uploadToSignedUrl).not.toHaveBeenCalled()
    expect(props.onFileReplaced).not.toHaveBeenCalled()
  })

  it('shows its own message when the storage upload fails and does not confirm', async () => {
    uploadToSignedUrl.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const props = setup()
    pick(pdf())
    expect(await screen.findByText(/could not be sent to storage/)).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()
    expect(props.onFileReplaced).not.toHaveBeenCalled()
  })

  it('shows its own message for each refusal when the check fails', async () => {
    confirm.mockResolvedValue({ error: 'x', code: 'password_protected' })
    const props = setup()
    pick(pdf())
    expect(await screen.findByText(/password protected\. Remove the password/)).toBeInTheDocument()
    expect(props.onFileReplaced).not.toHaveBeenCalled()
  })

  it('shows a message and keeps the draft when a call throws', async () => {
    confirm.mockRejectedValue(new Error('network'))
    const props = setup()
    pick(pdf())
    expect(await screen.findByText(/Something went wrong while uploading/)).toBeInTheDocument()
    expect(props.onFileReplaced).not.toHaveBeenCalled()
  })

  it('moves on only once a file is there', () => {
    const props = setup({ draft: draft() })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    return waitFor(() => expect(props.onContinue).toHaveBeenCalled())
  })

  it('keeps Continue off until there is a file', () => {
    setup()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('warns before replacing a file that has fields, and uploads only after yes', async () => {
    const props = setup({ draft: draft(), fieldCount: 2 })
    pick(pdf())
    expect(await screen.findByText(/Fields on pages that no longer exist will be removed/)).toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
    await waitFor(() => expect(props.onFileReplaced).toHaveBeenCalled())
  })

  it('saves a changed title before moving on', async () => {
    update.mockResolvedValue({ success: true, data: { draft: draft({ title: 'New title' }) } })
    const props = setup({ draft: draft() })
    fireEvent.change(screen.getByLabelText(/Document title/), { target: { value: 'New title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(props.onContinue).toHaveBeenCalled())
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ title: 'New title', brand: 'staff', expectedUpdatedAt: draft().updatedAt }))
    expect(props.onDetailsSaved).toHaveBeenCalled()
  })

  it('holds Continue back while the client save is pending, so two saves never overlap', async () => {
    let finish: (value: unknown) => void = () => undefined
    let inFlight = 0
    let mostInFlight = 0
    update.mockImplementation(
      () =>
        new Promise((resolve) => {
          inFlight += 1
          mostInFlight = Math.max(mostInFlight, inFlight)
          finish = (value) => {
            inFlight -= 1
            resolve(value)
          }
        })
    )
    const props = setup({ draft: draft() })
    await screen.findByRole('option', { name: 'Acme Ltd' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'v1' } })
    const continueButton = screen.getByRole('button', { name: 'Continue' })
    await waitFor(() => expect(continueButton).toBeDisabled())
    fireEvent.click(continueButton)
    expect(update).toHaveBeenCalledTimes(1)

    finish({ success: true, data: { draft: draft({ vendorId: 'v1' }) } })
    await waitFor(() => expect(continueButton).toBeEnabled())
    expect(props.onDetailsSaved).toHaveBeenCalledTimes(1)
    expect(mostInFlight).toBe(1)
  })
})
