import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SigningUploadedGuestView } from '@/components/features/guest/signing/SigningUploadedGuestView'
import { SigningUploadedStaffView } from '@/components/features/signing/SigningUploadedStaffView'
import { BYTES, respond, signerModel, standardFields } from './signer-fixtures'

vi.mock('@/components/features/signing/uploaded/usePdfBytes', () => ({
  usePdfBytes: () => ({ data: BYTES, error: null, loading: false }),
}))

// jsdom cannot draw a PDF: a page is a box of a known size, with the person's boxes inside it.
vi.mock('@/components/features/signing/uploaded/PdfPagesLazy', () => ({
  PdfPagesLazy: ({
    pages,
    renderOverlay,
  }: {
    pages: Array<{ page: number }>
    renderOverlay?: (page: unknown, size: { width: number; height: number }) => React.ReactNode
  }) => (
    <div>
      {pages.map((page) => (
        <div key={page.page} data-testid={`page-${page.page}`} style={{ position: 'relative', width: 600, height: 800 }}>
          {renderOverlay?.(page, { width: 600, height: 800 })}
        </div>
      ))}
    </div>
  ),
}))

const VIEWS = [
  ['staff', SigningUploadedStaffView, {}],
  ['guest', SigningUploadedGuestView, { brand: 'guest' as const, senderName: 'The Anchor' }],
] as const

let fetchMock: ReturnType<typeof vi.fn>
let completeResponse: () => Response

beforeEach(() => {
  completeResponse = () => respond(201, { success: true, signed: true, completed: false })
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/sign/tok/fields') return respond(200, { success: true, fields: standardFields(), agreedText: 'x', party: {} })
    if (url.startsWith('/api/sign/tok/fields/')) return respond(200, { success: true, savedAt: '2026-12-04T10:00:00.000Z' })
    if (url === '/api/sign/tok/complete') return completeResponse()
    return respond(404, { success: false })
  })
  vi.stubGlobal('fetch', fetchMock)
  // jsdom does not scroll.
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(VIEWS)('the signer page in the %s look', (_brand, View, overrides) => {
  const model = (extra = {}) => signerModel({ ...overrides, ...extra })

  async function open(extra = {}) {
    const user = userEvent.setup()
    const view = render(<View model={model(extra)} />)
    await screen.findByRole('button', { name: /company number, required/i })
    return { user, view }
  }

  it('shows the person their own boxes on the document, named for a screen reader', async () => {
    await open()
    expect(within(screen.getByTestId('page-1')).getByRole('button', { name: /VAT number, required, empty/i })).toBeInTheDocument()
    const page2 = within(screen.getByTestId('page-2'))
    expect(page2.getByRole('button', { name: /signature, required/i })).toBeInTheDocument()
    expect(page2.getByRole('checkbox', { name: /send me news/i })).toBeInTheDocument()
    // The date and the full name fill themselves and are shown as such.
    expect(page2.getByText(/filled in when you sign/i)).toBeInTheDocument()
    expect(screen.getByText(/4 things to complete/i)).toBeInTheDocument()
  })

  it('does not ask a private individual for a job title or authority', async () => {
    await open()
    expect(screen.queryByLabelText(/job title/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/authorised to sign/i)).not.toBeInTheDocument()
  })

  it('asks a company signer for both and names the company', async () => {
    await open({ signingForCompany: true, companyName: 'Example Ltd' })
    expect(screen.getByLabelText(/your job title/i)).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'I am authorised to sign this for Example Ltd.' })).toBeInTheDocument()
  })

  it('keeps Sign disabled, says what is missing, and enables it when everything is done', async () => {
    const { user } = await open()
    const sign = screen.getByRole('button', { name: /sign document/i })
    expect(sign).toBeDisabled()
    expect(screen.getByText(/still to do: fill in "Company number"/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /company number, required/i }))
    await user.type(await screen.findByRole('textbox', { name: /^company number/i }), '12345678')
    await user.click(screen.getByRole('button', { name: /^done$/i }))
    await user.click(screen.getByRole('button', { name: /VAT number, required/i }))
    await user.type(await screen.findByRole('textbox', { name: /^VAT number/i }), 'GB123')
    await user.click(screen.getByRole('button', { name: /^done$/i }))

    await user.click(screen.getByRole('button', { name: /^type it$/i }))
    await user.type(screen.getByLabelText(/your full legal name/i), 'Sam Example')
    await user.click(screen.getByRole('checkbox', { name: signerModel().agreedText }))
    await waitFor(() => expect(sign).toBeEnabled())
    expect(screen.queryByText(/still to do/i)).not.toBeInTheDocument()
  })

  it('previews a typed name in the handwriting font', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: /^type it$/i }))
    await user.type(screen.getByLabelText(/your full legal name/i), 'Sam Example')
    const previews = screen.getAllByTestId('typed-signature')
    expect(previews.length).toBeGreaterThan(0)
    for (const preview of previews) {
      expect(preview.className).toContain('font-signing')
      expect(preview).toHaveTextContent(/sam example|sign here/i)
    }
  })

  it('shows the confirmation only after the server accepts the signature', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: /^type it$/i }))
    await user.click(screen.getByRole('checkbox', { name: /send me news/i }))
    await user.type(screen.getByLabelText(/your full legal name/i), 'Sam Example')
    await user.click(screen.getByRole('checkbox', { name: signerModel().agreedText }))
    // Fill the two required boxes by the keyboard route: Enter opens the box.
    for (const name of [/company number, required/i, /VAT number, required/i]) {
      fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' })
      const field = await screen.findByRole('textbox', { name: /company/i.test(name.source) ? /^company number/i : /^VAT number/i })
      await user.type(field, 'x1')
      await user.click(screen.getByRole('button', { name: /^done$/i }))
    }

    completeResponse = () =>
      respond(409, { success: false, error: { code: 'REFUSED', message: 'This document is no longer open for signing.', reason: 'document_not_open' } })
    await user.click(screen.getByRole('button', { name: /sign document/i }))
    expect(await screen.findByText('This document is no longer open for signing.')).toBeInTheDocument()
    expect(screen.queryByText(/signed, thank you/i)).not.toBeInTheDocument()
    // What they typed is still there.
    expect(screen.getByLabelText(/your full legal name/i)).toHaveValue('Sam Example')

    completeResponse = () => respond(201, { success: true, signed: true, completed: false })
    await user.click(screen.getByRole('button', { name: /sign document/i }))
    expect(await screen.findByText(/signed, thank you/i)).toBeInTheDocument()
    expect(screen.getByText(/email you the finished copy once everyone has signed/i)).toBeInTheDocument()
  })

  it('shows a server failure that is not a refusal as a plain message, not as success', async () => {
    const { user } = await open()
    completeResponse = () => {
      throw new Error('offline')
    }
    await user.click(screen.getByRole('button', { name: /^type it$/i }))
    await user.type(screen.getByLabelText(/your full legal name/i), 'Sam Example')
    await user.click(screen.getByRole('checkbox', { name: signerModel().agreedText }))
    for (const name of [/company number, required/i, /VAT number, required/i]) {
      fireEvent.keyDown(screen.getByRole('button', { name }), { key: ' ' })
      await user.type(await screen.findByRole('textbox', { name: /company/i.test(name.source) ? /^company number/i : /^VAT number/i }), 'x1')
      await user.click(screen.getByRole('button', { name: /^done$/i }))
    }
    await user.click(screen.getByRole('button', { name: /sign document/i }))
    expect(await screen.findByText(/did not go through/i)).toBeInTheDocument()
    expect(screen.queryByText(/signed, thank you/i)).not.toBeInTheDocument()
  })

  it('walks to the first thing with Next and opens the box for typing', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: /^next$/i }))
    expect(await screen.findByRole('textbox', { name: /^company number/i })).toHaveFocus()
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })

  it('offers decline with a reason and confirms it was recorded', async () => {
    const user = userEvent.setup()
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/sign/tok/decline'
        ? respond(200, { success: true })
        : respond(200, { success: true, fields: standardFields(), agreedText: 'x', party: {} })
    )
    render(<View model={model()} />)
    await screen.findByRole('button', { name: /company number, required/i })
    await user.click(screen.getByRole('button', { name: /i do not want to sign this/i }))
    await user.type(screen.getByLabelText(/reason/i), 'Wrong terms')
    await user.click(screen.getByRole('button', { name: /^decline$/i }))
    expect(await screen.findByText(/we have recorded that you declined/i)).toBeInTheDocument()
  })

  it('shows a blocked link as a plain message', () => {
    render(<View model={model({ phase: 'blocked', blockedMessage: 'This document has been withdrawn.' })} />)
    expect(screen.getByText('This document has been withdrawn.')).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows an already signed link as signed', () => {
    render(<View model={model({ phase: 'signed' })} />)
    expect(screen.getByText(/you have signed this document/i)).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a refusal of the field list instead of an empty page', async () => {
    fetchMock.mockImplementation(async () =>
      respond(409, { success: false, error: { code: 'REFUSED', message: 'Please open the document before you sign it.', reason: 'document_not_viewed' } })
    )
    render(<View model={model()} />)
    expect(await screen.findByText('Please open the document before you sign it.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /reload this page/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /sign document/i })).toBeDisabled()
  })
})

describe('the two brands', () => {
  const textOf = (container: HTMLElement): string => container.textContent ?? ''

  it('The Anchor page carries nothing of Orange Jelly', async () => {
    const { container } = render(
      <SigningUploadedGuestView model={signerModel({ brand: 'guest', senderName: 'The Anchor', message: 'See you soon.' })} />
    )
    await screen.findByRole('button', { name: /company number, required/i })
    expect(textOf(container)).not.toMatch(/orange jelly/i)
    expect(textOf(container)).toMatch(/The Anchor/)
    expect(container.querySelector('img[alt*="Orange" i]')).toBeNull()
    // Sentence case on the guest page.
    expect(screen.getByRole('button', { name: 'Sign document' })).toBeInTheDocument()
  })

  it('the Orange Jelly page carries nothing of The Anchor', async () => {
    const { container } = render(<SigningUploadedStaffView model={signerModel({ message: 'Thanks.' })} />)
    await screen.findByRole('button', { name: /company number, required/i })
    expect(textOf(container)).not.toMatch(/the anchor/i)
    expect(container.querySelector('img[alt*="Anchor" i]')).toBeNull()
    // Title Case on the staff page.
    expect(screen.getByRole('button', { name: 'Sign Document' })).toBeInTheDocument()
  })
})
