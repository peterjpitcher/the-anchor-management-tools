import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { UploadListRow } from '@/lib/signing/uploads/types'

const mocks = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock('@/app/actions/signing-upload-client', () => ({
  listUploadedDocumentsForClient: mocks.list,
  getClientContactsForSigning: vi.fn(),
  listClientsForSigning: vi.fn(),
}))

import { UploadedDocumentsPanel } from '@/components/features/signing/uploaded/UploadedDocumentsPanel'

const VENDOR = '77777777-7777-4777-8777-777777777777'

function row(over: Partial<UploadListRow> = {}): UploadListRow {
  return {
    draftId: 'draft-1',
    seriesId: 'draft-1',
    title: 'Services agreement',
    brand: 'staff',
    version: 1,
    documentId: 'doc-1',
    status: 'part_signed',
    signerNames: ['Sam Signer'],
    signedCount: 1,
    signerCount: 2,
    updatedAt: '2026-12-03T10:00:00.000Z',
    expiresAt: null,
    vendorName: null,
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('UploadedDocumentsPanel', () => {
  it('lists the documents with their status and an Open link to each one', async () => {
    mocks.list.mockResolvedValue({
      success: true,
      data: [row(), row({ draftId: 'draft-2', documentId: null, status: 'draft', title: 'NDA' })],
    })
    render(<UploadedDocumentsPanel vendorId={VENDOR} />)
    expect(await screen.findByText('Services agreement')).toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith(VENDOR)
    expect(screen.getByText('Partly signed')).toBeInTheDocument()
    expect(screen.getByText('Draft')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open.*Services agreement/ })).toHaveAttribute('href', '/documents-to-sign/draft-1')
    expect(screen.getByRole('link', { name: /Open.*NDA/ })).toHaveAttribute('href', '/documents-to-sign/draft-2')
  })

  it('says plainly when a client has no documents', async () => {
    mocks.list.mockResolvedValue({ success: true, data: [] })
    render(<UploadedDocumentsPanel vendorId={VENDOR} />)
    expect(await screen.findByText('No uploaded documents')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('renders nothing at all for anyone who is not a super admin', async () => {
    mocks.list.mockResolvedValue({ success: false, error: 'Insufficient permissions', code: 'forbidden' })
    const { container } = render(<UploadedDocumentsPanel vendorId={VENDOR} />)
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled())
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement())
    expect(screen.queryByText('Uploaded Documents')).not.toBeInTheDocument()
  })

  it('shows an error, not an empty state, when the list could not be read', async () => {
    mocks.list.mockResolvedValue({ success: false, error: 'Something went wrong' })
    render(<UploadedDocumentsPanel vendorId={VENDOR} />)
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument()
    expect(screen.queryByText('No uploaded documents')).not.toBeInTheDocument()
  })

  it('shows an error when the action itself throws', async () => {
    mocks.list.mockRejectedValue(new Error('network'))
    render(<UploadedDocumentsPanel vendorId={VENDOR} />)
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument()
  })
})
