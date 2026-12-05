import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { draft, field, recipient } from './fixtures'

const saveRecipients = vi.fn()
const saveFields = vi.fn()
const getDraft = vi.fn()

vi.mock('@/app/actions/signing-uploads', () => ({
  requestDraftFileUpload: vi.fn(),
  confirmDraftFileUpload: vi.fn(),
  updateDraftDetails: vi.fn(),
  getUploadDraft: (...args: unknown[]) => getDraft(...args),
  saveDraftRecipients: (...args: unknown[]) => saveRecipients(...args),
  saveDraftFields: (...args: unknown[]) => saveFields(...args),
}))
vi.mock('@/app/actions/signing-upload-signature', () => ({
  getMySavedSignature: vi.fn(async () => ({ success: true, data: { hasSignature: true, updatedAt: null, previewUrl: 'https://example.test/sig.png' } })),
  saveMySignatureImage: vi.fn(),
}))
vi.mock('@/app/actions/signing-upload-send', () => ({ signOwnerPart: vi.fn(), sendUploadedDocument: vi.fn() }))
vi.mock('@/app/actions/signing-upload-client', () => ({
  listClientsForSigning: vi.fn(async () => ({ success: true, data: [] })),
  getClientContactsForSigning: vi.fn(async () => ({ success: true, data: [] })),
  listUploadedDocumentsForClient: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/features/signing/uploaded/usePdfBytes', () => ({
  usePdfBytes: () => ({ data: new ArrayBuffer(8), error: null, loading: false }),
}))
vi.mock('@/components/features/signing/uploaded/PdfPagesLazy', () => ({ PdfPagesLazy: () => <div>pages</div> }))
vi.mock('@/components/features/signing/uploaded/FieldCanvas', () => ({ FieldCanvas: () => null }))

import { UploadWizard } from '@/components/features/signing/uploaded/wizard/UploadWizard'

const sam = recipient('a', { name: 'Sam', email: 'sam@example.com', order: 1 })

async function settle(ms = 900): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('UploadWizard', () => {
  it('lists the five steps by name', () => {
    render(<UploadWizard draft={draft({ recipients: [sam] })} ownerHasSavedSignature />)
    expect(screen.getAllByText('Sign your part').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Review and send').length).toBeGreaterThan(0)
    expect(screen.queryByText(/coming next/)).not.toBeInTheDocument()
  })

  it('lands on the fields for an unsigned draft, and on the review once signed', () => {
    const placed = { recipients: [sam], fields: [field('f1', { recipientKey: 'a' })] }
    const { unmount } = render(<UploadWizard draft={draft(placed)} ownerHasSavedSignature />)
    expect(screen.getByText('Step 3: Place the fields')).toBeInTheDocument()
    unmount()
    render(
      <UploadWizard
        draft={draft({
          ...placed,
          ownerSignedAt: '2026-12-04T10:05:00.000Z',
          ownerSignature: {
            signedAt: '2026-12-04T10:05:00.000Z',
            typedName: 'Pat Owner',
            agreedText: 'x',
            ip: null,
            userAgent: null,
            city: null,
            region: null,
            country: null,
            signatureImageSha256: null,
            originalSha256: 'abc',
            fieldsSha256: 'def',
          },
        })}
        ownerHasSavedSignature
      />
    )
    expect(screen.getByText('Step 5: Review and send')).toBeInTheDocument()
  })

  it('starts on the first step with something left to do', () => {
    render(<UploadWizard draft={draft({ originalPdfPath: null, pageCount: null, pages: [] })} ownerHasSavedSignature />)
    expect(screen.getByText('Step 1: Upload your PDF')).toBeInTheDocument()
  })

  it('saves an edit with the draft time and then shows Saved', async () => {
    saveRecipients.mockImplementation(async (input: { recipients: unknown[] }) => ({
      success: true,
      data: { draft: draft({ recipients: input.recipients as never, updatedAt: '2026-12-04T10:05:00.000Z' }) },
    }))
    render(<UploadWizard draft={draft({ recipients: [sam] })} ownerHasSavedSignature />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByText('Step 2: Who signs?')
    fireEvent.change(screen.getAllByLabelText(/Full name/)[0], { target: { value: 'Samantha' } })
    await settle()
    await waitFor(() => expect(saveRecipients).toHaveBeenCalledTimes(1))
    expect(saveRecipients).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: 'draft-1', expectedUpdatedAt: '2026-12-04T10:00:00.000Z' })
    )
    expect(await screen.findByText('Saved')).toBeInTheDocument()
  })

  it('shows the stale alert and reloads the draft from Try Again', async () => {
    saveRecipients.mockResolvedValue({ error: 'Someone changed this draft. Reload.', code: 'stale' })
    getDraft.mockResolvedValue({ success: true, data: draft({ recipients: [recipient('a', { name: 'Reloaded', order: 1 })] }) })
    render(<UploadWizard draft={draft({ recipients: [sam] })} ownerHasSavedSignature />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByText('Step 2: Who signs?')
    fireEvent.change(screen.getAllByLabelText(/Full name/)[0], { target: { value: 'Samantha' } })
    await settle()
    expect(await screen.findByText('This draft has changed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }))
    await waitFor(() => expect(getDraft).toHaveBeenCalledWith('draft-1'))
    await waitFor(() => expect(screen.queryByText('This draft has changed')).not.toBeInTheDocument())
    // A reloaded draft with people lands on step 3; step 2 shows the server's copy.
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }))
    expect((await screen.findAllByLabelText(/Full name/))[0]).toHaveValue('Reloaded')
  })

  it('keeps the edit on screen and offers a retry when a save fails', async () => {
    saveRecipients.mockResolvedValueOnce({ error: 'Storage is down.' })
    saveRecipients.mockImplementation(async (input: { recipients: unknown[] }) => ({
      success: true,
      data: { draft: draft({ recipients: input.recipients as never }) },
    }))
    render(<UploadWizard draft={draft({ recipients: [sam] })} ownerHasSavedSignature />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByText('Step 2: Who signs?')
    fireEvent.change(screen.getAllByLabelText(/Full name/)[0], { target: { value: 'Samantha' } })
    await settle()
    expect(await screen.findByText('Your changes are not saved')).toBeInTheDocument()
    expect(screen.getByText('Storage is down.')).toBeInTheDocument()
    expect((screen.getAllByLabelText(/Full name/)[0] as HTMLInputElement).value).toBe('Samantha')
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }))
    await waitFor(() => expect(saveRecipients).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText('Your changes are not saved')).not.toBeInTheDocument())
  })

  it('drops a removed person\'s fields and saves them away before the shorter list', async () => {
    const calls: string[] = []
    saveFields.mockImplementation(async (input: { fields: unknown[] }) => {
      calls.push('fields')
      return { success: true, data: { draft: draft({ fields: input.fields as never }) } }
    })
    saveRecipients.mockImplementation(async (input: { recipients: unknown[] }) => {
      calls.push('recipients')
      return { success: true, data: { draft: draft({ recipients: input.recipients as never }) } }
    })
    const kim = recipient('b', { name: 'Kim', email: 'kim@example.com', order: 2 })
    render(<UploadWizard draft={draft({ recipients: [sam, kim], fields: [field('f1', { recipientKey: 'a' }), field('f2', { recipientKey: 'b' })] })} ownerHasSavedSignature />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByText('Step 2: Who signs?')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Kim' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await settle()
    await waitFor(() => expect(calls).toEqual(['fields', 'recipients']))
    expect(saveFields).toHaveBeenCalledWith(expect.objectContaining({ fields: [expect.objectContaining({ id: 'f1' })] }))
  })

  it('saves an empty signer list when the last person is removed, and going back flushes it', async () => {
    saveFields.mockImplementation(async (input: { fields: unknown[] }) => ({
      success: true,
      data: { draft: draft({ fields: input.fields as never }) },
    }))
    saveRecipients.mockImplementation(async (input: { recipients: unknown[] }) => ({
      success: true,
      data: { draft: draft({ recipients: input.recipients as never, updatedAt: '2026-12-04T10:07:00.000Z' }) },
    }))
    render(<UploadWizard draft={draft({ recipients: [sam], fields: [field('f1', { recipientKey: 'a' })] })} ownerHasSavedSignature />)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await screen.findByText('Step 2: Who signs?')
    fireEvent.click(screen.getByRole('button', { name: 'Remove Sam' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    // Back straight away, before the autosave timer: the empty list must still be saved.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await settle()
    await waitFor(() => expect(saveRecipients).toHaveBeenCalledWith(expect.objectContaining({ recipients: [] })))
    expect(await screen.findByText('Step 1: Upload your PDF')).toBeInTheDocument()
  })

  it('moves on to signing your part once step 3 is complete', async () => {
    saveFields.mockImplementation(async (input: { fields: unknown[] }) => ({
      success: true,
      data: { draft: draft({ fields: input.fields as never }) },
    }))
    render(<UploadWizard draft={draft({ recipients: [sam], fields: [{ ...field('f1', { recipientKey: 'a' }), page: 1 }] })} ownerHasSavedSignature />)
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('Step 4: Sign your part')).toBeInTheDocument()
  })
})
