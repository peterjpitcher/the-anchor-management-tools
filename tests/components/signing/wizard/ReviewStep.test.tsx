import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { draft, field, recipient } from './fixtures'

const mocks = vi.hoisted(() => ({
  updateDraftDetails: vi.fn(),
  sendUploadedDocument: vi.fn(),
  refresh: vi.fn(),
  bytes: { data: new ArrayBuffer(8) as ArrayBuffer | null, error: null as string | null, loading: false },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: mocks.refresh }) }))
vi.mock('@/app/actions/signing-uploads', () => ({ updateDraftDetails: mocks.updateDraftDetails }))
vi.mock('@/app/actions/signing-upload-send', () => ({ sendUploadedDocument: mocks.sendUploadedDocument, signOwnerPart: vi.fn() }))
vi.mock('@/components/features/signing/uploaded/usePdfBytes', () => ({ usePdfBytes: () => mocks.bytes }))
vi.mock('@/components/features/signing/uploaded/PdfPagesLazy', () => ({
  PdfPagesLazy: ({ pages, renderOverlay }: { pages: Array<{ page: number }>; renderOverlay?: (p: unknown, s: unknown) => React.ReactNode }) => (
    <div>{pages.map((p) => <div key={p.page}>{renderOverlay?.(p, { width: 500, height: 700 })}</div>)}</div>
  ),
}))

import { ReviewStep } from '@/components/features/signing/uploaded/wizard/ReviewStep'

const SIGNED_AT = '2026-12-04T10:05:00.000Z'
const sam = recipient('a', { name: 'Sam', email: 'sam@example.com', order: 1 })
const kim = recipient('b', { name: 'Kim', email: 'kim@example.com', order: 2 })

function setup(over = {}) {
  const props = {
    draft: draft({ recipients: [sam, kim], fields: [field('f1', { recipientKey: 'a' }), field('f2', { recipientKey: 'b', page: 2 })], ownerSignedAt: SIGNED_AT, ...over }),
    onDraftChanged: vi.fn(),
    onNeedsSignOff: vi.fn(),
    onStale: vi.fn(),
    onBack: vi.fn(),
  }
  render(<ReviewStep {...props} />)
  return props
}

async function pressSend(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Send') as HTMLElement)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.bytes = { data: new ArrayBuffer(8), error: null, loading: false }
})

describe('ReviewStep', () => {
  it('gives the side panel and the document their own scroll areas on a large screen, inside a workspace one screen tall', () => {
    // Sticky never worked inside the Card, which clips its content: see workspace-layout.ts.
    setup()
    const documentPane = document.body.querySelector('[data-document-pane]')
    const workspace = documentPane?.parentElement
    const sidePane = workspace?.firstElementChild
    expect(documentPane).not.toBeNull()
    expect(sidePane).not.toBe(documentPane)
    for (const pane of [sidePane, documentPane]) {
      expect(pane?.classList.contains('lg:overflow-y-auto')).toBe(true)
      expect(pane?.classList.contains('min-h-0')).toBe(true)
    }
    expect(workspace?.classList.contains('lg:h-[calc(100dvh-20rem)]')).toBe(true)
    expect(document.body.querySelector('[class*="lg:sticky"]')).toBeNull()
  })

  it('outlines the signers\' fields on the preview and shows who it goes to and under which brand', () => {
    setup()
    expect(document.querySelectorAll('[data-outline-field]')).toHaveLength(2)
    expect(screen.getByText('Orange Jelly')).toBeInTheDocument()
    expect(screen.getByText(/sam@example.com/)).toBeInTheDocument()
  })

  it('does not send until the confirmation, and the confirmation names every address', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('sam@example.com, kim@example.com')
    expect(dialog).toHaveTextContent('cannot be undone')
    expect(mocks.sendUploadedDocument).not.toHaveBeenCalled()
  })

  it('sends against the draft time and lists each person\'s delivery, including failures', async () => {
    mocks.sendUploadedDocument.mockResolvedValue({
      success: true,
      data: {
        documentId: 'doc-1',
        deliveries: [
          { partyId: 'p1', name: 'Sam', email: 'sam@example.com', email_status: 'sent' },
          { partyId: 'p2', name: 'Kim', email: 'kim@example.com', email_status: 'failed', uncertain: false },
        ],
      },
    })
    setup()
    await pressSend()
    expect(await screen.findByText('Sent for signing')).toBeInTheDocument()
    expect(mocks.sendUploadedDocument).toHaveBeenCalledWith({ draftId: 'draft-1', expectedUpdatedAt: '2026-12-04T10:00:00.000Z' })
    expect(screen.getByText('Email sent')).toBeInTheDocument()
    expect(screen.getByText('Email not confirmed')).toBeInTheDocument()
    expect(screen.getByText(/Services agreement created, but the email to Kim was not sent/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View the Record' }))
    expect(mocks.refresh).toHaveBeenCalled()
  })

  it('shows a refused send as the server worded it and never shows success', async () => {
    mocks.sendUploadedDocument.mockResolvedValue({ success: false, error: 'Every signer needs a signature field.', code: 'missing_signature_field' })
    setup()
    await pressSend()
    expect(await screen.findByText('Every signer needs a signature field.')).toBeInTheDocument()
    expect(screen.queryByText('Sent for signing')).not.toBeInTheDocument()
  })

  it('takes him back to step 4 when Send says the sign-off is out of date', async () => {
    mocks.sendUploadedDocument.mockResolvedValue({ success: false, error: 'The document changed after you signed. Sign it again.', code: 'signoff_stale' })
    const props = setup()
    await pressSend()
    await waitFor(() => expect(props.onNeedsSignOff).toHaveBeenCalledWith('The document changed after you signed. Sign it again.'))
    expect(screen.queryByText('Sent for signing')).not.toBeInTheDocument()
  })

  it('never offers Send on a draft with no sign-off: pressing it goes back to sign', async () => {
    const props = setup({ ownerSignedAt: null })
    await pressSend()
    await waitFor(() => expect(props.onNeedsSignOff).toHaveBeenCalled())
    expect(mocks.sendUploadedDocument).not.toHaveBeenCalled()
  })

  it('saves a changed personal message first and sends against the new draft time', async () => {
    mocks.updateDraftDetails.mockResolvedValue({
      success: true,
      data: { draft: draft({ recipients: [sam, kim], ownerSignedAt: SIGNED_AT, message: 'Hello', updatedAt: '2026-12-04T10:01:00.000Z' }) },
    })
    mocks.sendUploadedDocument.mockResolvedValue({ success: true, data: { documentId: 'doc-1', deliveries: [] } })
    const props = setup()
    fireEvent.change(screen.getByLabelText(/short message/), { target: { value: 'Hello' } })
    await pressSend()
    await screen.findByText('Sent for signing')
    expect(mocks.updateDraftDetails).toHaveBeenCalledWith({ draftId: 'draft-1', expectedUpdatedAt: '2026-12-04T10:00:00.000Z', message: 'Hello' })
    expect(mocks.sendUploadedDocument).toHaveBeenCalledWith({ draftId: 'draft-1', expectedUpdatedAt: '2026-12-04T10:01:00.000Z' })
    expect(props.onDraftChanged).toHaveBeenCalled()
  })

  it('sends nothing when the message cannot be saved', async () => {
    mocks.updateDraftDetails.mockResolvedValue({ success: false, error: 'Someone changed this draft.', code: 'stale' })
    const props = setup()
    fireEvent.change(screen.getByLabelText(/short message/), { target: { value: 'Hello' } })
    await pressSend()
    await waitFor(() => expect(props.onStale).toHaveBeenCalled())
    expect(mocks.sendUploadedDocument).not.toHaveBeenCalled()
    expect(screen.queryByText('Sent for signing')).not.toBeInTheDocument()
  })

  it('says so when the preview cannot be built', () => {
    mocks.bytes = { data: null, error: 'The document could not be loaded', loading: false }
    setup()
    expect(screen.getByText('The preview could not be built')).toBeInTheDocument()
  })
})
