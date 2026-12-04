import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { UploadedDocumentRecord as RecordData } from '@/lib/signing/uploads/record-types'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  withdraw: vi.fn(),
  newVersion: vi.fn(),
  remind: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }) }))
vi.mock('@/app/actions/signing-upload-manage', () => ({
  withdrawUploadedDocument: mocks.withdraw,
  startNewVersion: mocks.newVersion,
  sendUploadedReminder: mocks.remind,
  getUploadedDocumentRecord: vi.fn(),
}))

import { UploadedDocumentRecord } from '@/components/features/signing/uploaded/UploadedDocumentRecord'

function party(id: string, over: Record<string, unknown> = {}) {
  return {
    id, document_id: 'doc-1', role: 'client', name: `Person ${id}`, email: `${id}@example.com`, status: 'pending', first_opened_at: null,
    document_viewed_at: null, method: null, typed_name: null, signed_at: null, declined_at: null, decline_reason: null,
    signing_for_company: false, company_name: null, ...over,
  }
}

function record(over: Record<string, unknown> = {}, docOver: Record<string, unknown> = {}, parties?: unknown[]): RecordData {
  const base = {
    draft: { id: 'draft-1', seriesId: 's1', title: 'Services agreement', brand: 'staff', message: null, vendorId: null, pageCount: 2, pages: [], recipients: [], ownerSignedAt: '2026-12-04T10:00:00.000Z', createdAt: '2026-12-04T09:00:00.000Z' },
    document: {
      id: 'doc-1', kind: 'uploaded_document', status: 'part_signed', brand: 'staff', title: 'Services agreement', sent_at: '2026-12-04T10:00:00.000Z',
      expires_at: '2027-01-03T10:00:00.000Z', completed_at: null, voided_at: null, void_reason: null,
      parties: parties ?? [party('owner', { role: 'company', name: 'Pat', status: 'signed', signed_at: '2026-12-04T10:00:00.000Z', method: 'sender' }), party('sam'), party('kim', { status: 'signed', signed_at: '2026-12-05T09:30:00.000Z', method: 'link', typed_name: 'Kim Smith' })],
      ...docOver,
    },
    status: 'part_signed',
    fields: [],
    events: [],
    versions: [{ draftId: 'draft-1', documentId: 'doc-1', version: 1, status: 'part_signed', sentAt: '2026-12-04T10:00:00.000Z', completedAt: null, isThis: true }],
    ...over,
  }
  return base as unknown as RecordData
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('UploadedDocumentRecord', () => {
  it('describes the outside signers: partly signed once one has signed, and reminds only the outstanding one', () => {
    render(<UploadedDocumentRecord record={record()} />)
    expect(screen.getAllByText('Partly signed').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Remind Person sam' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remind Person kim' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remind Person owner' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send a New Version' })).toBeInTheDocument()
  })

  it('says waiting, not partly signed, when only the owner has signed', () => {
    render(<UploadedDocumentRecord record={record({}, {}, [party('owner', { role: 'company', status: 'signed' }), party('sam')])} />)
    expect(screen.getAllByText('Waiting to be signed').length).toBeGreaterThan(0)
    expect(screen.queryByText('Partly signed')).not.toBeInTheDocument()
  })

  it('hides Withdraw and Remind on a completed document and offers the finished PDF', () => {
    render(<UploadedDocumentRecord record={record({ status: 'completed' }, { status: 'completed', completed_at: '2026-12-06T10:00:00.000Z' }, [party('owner', { role: 'company', status: 'signed' }), party('sam', { status: 'signed' })])} />)
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remind/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download Finished PDF' })).toHaveAttribute('href', '/api/signing/documents/doc-1/pdf')
    expect(screen.getByRole('link', { name: 'Download Original Upload' })).toHaveAttribute('href', '/api/signing/uploads/draft-1/file')
  })

  it('shows no Withdraw, Remind or New Version on a replaced version, and a link to the newer draft when one exists', () => {
    const versions = [
      { draftId: 'draft-2', documentId: null, version: 2, status: 'draft', sentAt: null, completedAt: null, isThis: false },
      { draftId: 'draft-1', documentId: 'doc-1', version: 1, status: 'voided', sentAt: '2026-12-04T10:00:00.000Z', completedAt: null, isThis: true },
    ]
    render(<UploadedDocumentRecord record={record({ status: 'voided', versions }, { status: 'voided', voided_at: '2026-12-05T10:00:00.000Z', void_reason: 'Wrong fee' })} />)
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remind/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send a New Version' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Draft of Version 2' })).toHaveAttribute('href', '/documents-to-sign/draft-2')
    expect(screen.getAllByText(/Wrong fee/).length).toBeGreaterThan(0)
  })

  it('needs a reason, and a confirmation, before withdrawing', async () => {
    mocks.withdraw.mockResolvedValue({ success: true, data: { failedNotices: [] } })
    render(<UploadedDocumentRecord record={record()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    const dialog = await screen.findByRole('dialog')
    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw') as HTMLElement
    fireEvent.click(confirm)
    expect(await screen.findByText('Say why you are withdrawing this document.')).toBeInTheDocument()
    expect(mocks.withdraw).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Why are you withdrawing it?'), { target: { value: 'Wrong fee' } })
    fireEvent.click(confirm)
    await waitFor(() => expect(mocks.withdraw).toHaveBeenCalledWith({ documentId: 'doc-1', reason: 'Wrong fee' }))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled())
  })

  it('keeps the dialog open and shows the server\'s message when a withdraw is refused', async () => {
    mocks.withdraw.mockResolvedValue({ success: false, error: 'Only a document that is still waiting to be signed can be withdrawn.' })
    render(<UploadedDocumentRecord record={record()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(screen.getByLabelText('Why are you withdrawing it?'), { target: { value: 'Wrong fee' } })
    fireEvent.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw') as HTMLElement)
    expect(await screen.findByText('Only a document that is still waiting to be signed can be withdrawn.')).toBeInTheDocument()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('opens the new draft after Send a New Version', async () => {
    mocks.newVersion.mockResolvedValue({ success: true, data: { draftId: 'draft-2' } })
    render(<UploadedDocumentRecord record={record()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send a New Version' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/documents-to-sign/draft-2'))
  })

  it('does not move on when the new version fails', async () => {
    mocks.newVersion.mockResolvedValue({ success: false, error: 'The original file of this document is missing.' })
    render(<UploadedDocumentRecord record={record()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send a New Version' }))
    await waitFor(() => expect(mocks.newVersion).toHaveBeenCalled())
    expect(mocks.push).not.toHaveBeenCalled()
  })
})
