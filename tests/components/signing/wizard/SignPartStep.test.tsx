import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { OWNER_RECIPIENT_KEY } from '@/lib/signing/uploads/types'
import { uploadedOwnerAgreementText } from '@/lib/signing/uploads/wording'
import { draft, field, recipient } from './fixtures'

const mocks = vi.hoisted(() => ({
  getMySavedSignature: vi.fn(),
  saveMySignatureImage: vi.fn(),
  signOwnerPart: vi.fn(),
}))

vi.mock('@/app/actions/signing-upload-signature', () => ({
  getMySavedSignature: mocks.getMySavedSignature,
  saveMySignatureImage: mocks.saveMySignatureImage,
}))
vi.mock('@/app/actions/signing-upload-send', () => ({ signOwnerPart: mocks.signOwnerPart, sendUploadedDocument: vi.fn() }))
vi.mock('@/components/features/signing/uploaded/usePdfBytes', () => ({
  usePdfBytes: () => ({ data: new ArrayBuffer(8), error: null, loading: false }),
}))
vi.mock('@/components/features/signing/uploaded/PdfPagesLazy', () => ({
  PdfPagesLazy: ({ pages, renderOverlay }: { pages: Array<{ page: number }>; renderOverlay?: (p: unknown, s: unknown) => React.ReactNode }) => (
    <div>
      {pages.map((p) => (
        <div key={p.page} data-testid={`page-${p.page}`} className="relative">
          {renderOverlay?.(p, { width: 500, height: 700 })}
        </div>
      ))}
    </div>
  ),
}))

import { SignPartStep, type SignPartStepProps } from '@/components/features/signing/uploaded/wizard/SignPartStep'

const sam = recipient('a', { name: 'Sam', order: 1 })
const ownerSig = (id: string, page = 1) => field(id, { recipientKey: OWNER_RECIPIENT_KEY, type: 'signature', page })

function setup(over: Partial<SignPartStepProps> = {}, draftOver = {}) {
  const props: SignPartStepProps = {
    draft: draft({
      recipients: [sam],
      fields: [field('s1', { recipientKey: 'a' }), ownerSig('o1'), ownerSig('o2', 2)],
      ...draftOver,
    }),
    clearedNotice: null,
    onSigned: vi.fn(),
    onStale: vi.fn(),
    onBack: vi.fn(),
    onContinue: vi.fn(),
    ...over,
  }
  render(<SignPartStep {...props} />)
  return props
}

async function fillAndAgree(): Promise<void> {
  fireEvent.change(screen.getByLabelText('Your full name'), { target: { value: 'Pat Owner' } })
  fireEvent.click(screen.getByRole('checkbox', { name: uploadedOwnerAgreementText('Services agreement') }))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getMySavedSignature.mockResolvedValue({ success: true, data: { hasSignature: true, updatedAt: 'x', previewUrl: 'https://example.test/sig.png' } })
})

describe('SignPartStep', () => {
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

  it('puts his saved image in each of his signature fields, and none in the signer\'s', async () => {
    setup()
    await waitFor(() => expect(within(screen.getByTestId('page-1')).getByAltText('Your signature')).toBeInTheDocument())
    expect(within(screen.getByTestId('page-2')).getByAltText('Your signature')).toHaveAttribute('src', 'https://example.test/sig.png')
    expect(screen.getAllByAltText('Your signature')).toHaveLength(2)
  })

  it('offers an upload there and then when he has no saved image, and keeps Sign off until he has one', async () => {
    mocks.getMySavedSignature.mockResolvedValue({ success: true, data: { hasSignature: false, updatedAt: null, previewUrl: null } })
    setup()
    expect(await screen.findByText(/It is kept for next time/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upload Signature' })).toBeInTheDocument()
    await fillAndAgree()
    expect(screen.getByRole('button', { name: 'Sign Your Part' })).toBeDisabled()
    expect(screen.getByText('Add your signature image.')).toBeInTheDocument()
  })

  it('blocks Sign while a required text field is empty', async () => {
    setup({}, {
      fields: [
        field('s1', { recipientKey: 'a' }),
        ownerSig('o1'),
        field('t1', { recipientKey: OWNER_RECIPIENT_KEY, type: 'text', label: 'Company number', required: true }),
      ],
    })
    await screen.findAllByAltText('Your signature')
    await fillAndAgree()
    expect(screen.getByRole('button', { name: 'Sign Your Part' })).toBeDisabled()
    expect(screen.getByText('Fill in "Company number".')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: /Company number/ }), { target: { value: '12345678' } })
    expect(screen.getByRole('button', { name: 'Sign Your Part' })).toBeEnabled()
  })

  it('sends his name, the exact agreement wording and his text and tick values', async () => {
    mocks.signOwnerPart.mockResolvedValue({ success: true, data: { draft: draft({ ownerSignedAt: '2026-12-04T10:00:00.000Z' }) } })
    const props = setup({}, {
      fields: [
        field('s1', { recipientKey: 'a' }),
        ownerSig('o1'),
        field('t1', { recipientKey: OWNER_RECIPIENT_KEY, type: 'text', label: 'Company number', required: false }),
        field('c1', { recipientKey: OWNER_RECIPIENT_KEY, type: 'checkbox', required: false }),
      ],
    })
    await screen.findAllByAltText('Your signature')
    fireEvent.change(screen.getByRole('textbox', { name: /Company number/ }), { target: { value: '12345678' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tick box on page 1' }))
    await fillAndAgree()
    fireEvent.click(screen.getByRole('button', { name: 'Sign Your Part' }))
    await waitFor(() => expect(props.onSigned).toHaveBeenCalled())
    expect(mocks.signOwnerPart).toHaveBeenCalledWith({
      draftId: 'draft-1',
      expectedUpdatedAt: '2026-12-04T10:00:00.000Z',
      typedName: 'Pat Owner',
      agreed: true,
      agreedText: uploadedOwnerAgreementText('Services agreement'),
      values: { t1: '12345678', c1: 'true' },
    })
  })

  it('shows a failed sign as not signed, with the server\'s words, and does not move on', async () => {
    mocks.signOwnerPart.mockResolvedValue({ success: false, error: 'Your saved signature could not be read.', code: 'image_invalid' })
    const props = setup()
    await screen.findAllByAltText('Your signature')
    await fillAndAgree()
    fireEvent.click(screen.getByRole('button', { name: 'Sign Your Part' }))
    expect(await screen.findByText('Your saved signature could not be read.')).toBeInTheDocument()
    expect(screen.getByText('Not signed')).toBeInTheDocument()
    expect(props.onSigned).not.toHaveBeenCalled()
  })

  it('passes a stale draft to the wizard', async () => {
    mocks.signOwnerPart.mockResolvedValue({ success: false, error: 'Someone changed this draft. Reload the page and try again.', code: 'stale' })
    const props = setup()
    await screen.findAllByAltText('Your signature')
    await fillAndAgree()
    fireEvent.click(screen.getByRole('button', { name: 'Sign Your Part' }))
    await waitFor(() => expect(props.onStale).toHaveBeenCalled())
  })

  it('explains a cleared sign-off in plain words', async () => {
    setup({ clearedNotice: 'Your signature was cleared because you changed the fields.' })
    expect(await screen.findByText('Your signature was cleared because you changed the fields.')).toBeInTheDocument()
  })

  it('shows the signed state for a draft that is signed, unless Send said it is out of date', () => {
    const signed = {
      ownerSignedAt: '2026-12-04T10:05:00.000Z',
      ownerSignature: {
        signedAt: '2026-12-04T10:05:00.000Z', typedName: 'Pat Owner', agreedText: 'x', ip: null, userAgent: null, city: null,
        region: null, country: null, signatureImageSha256: null, originalSha256: 'a', fieldsSha256: 'b',
      },
    }
    const { unmount } = render(<SignPartStep draft={draft(signed)} clearedNotice={null} onSigned={vi.fn()} onStale={vi.fn()} onBack={vi.fn()} onContinue={vi.fn()} />)
    expect(screen.getByText('You have signed your part')).toBeInTheDocument()
    unmount()
    render(<SignPartStep draft={draft(signed)} clearedNotice="The document changed after you signed it." forceSign onSigned={vi.fn()} onStale={vi.fn()} onBack={vi.fn()} onContinue={vi.fn()} />)
    expect(screen.queryByText('You have signed your part')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign Your Part' })).toBeInTheDocument()
  })
})
