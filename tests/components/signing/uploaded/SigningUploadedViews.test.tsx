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

  /** Press the signature box, type the name in the chooser beside it and use it. */
  async function signTyped(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
    await user.click(screen.getByRole('button', { name: /signature, required|your signature, chosen/i }))
    const dialog = await screen.findByRole('dialog', { name: /your signature/i })
    await user.type(within(dialog).getByRole('textbox', { name: /your full legal name/i }), name)
    await user.click(within(dialog).getByRole('button', { name: /use this signature/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }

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
    // The date box shows today's date as the stamp will print it, never a cut-off sentence.
    const dateBox = page2.getByTitle('Filled in with the date you sign')
    expect(dateBox).toHaveTextContent(/^\d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}$/)
    expect(dateBox).toHaveAccessibleName(/filled in with the date you sign/i)
    expect(page2.queryByText(/filled in when you sign/i)).not.toBeInTheDocument()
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

    await signTyped(user, 'Sam Example')
    await user.click(screen.getByRole('checkbox', { name: signerModel().agreedText }))
    await waitFor(() => expect(sign).toBeEnabled())
    expect(screen.queryByText(/still to do/i)).not.toBeInTheDocument()
  })

  describe('filling a text box where it sits', () => {
    const putsTo = (id: string): unknown[] =>
      fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith(`/fields/${id}`) && (init as RequestInit)?.method === 'PUT')

    /** jsdom draws nothing: say how big each box is on screen. */
    function drawBoxesAt(width: number, height: number): () => void {
      const original = HTMLElement.prototype.getBoundingClientRect
      HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        const sized = this.id.startsWith('uploaded-field-')
        return { x: 0, y: 0, left: 10, top: 100, right: 10 + (sized ? width : 0), bottom: 100 + (sized ? height : 0), width: sized ? width : 0, height: sized ? height : 0, toJSON: () => ({}) }
      }
      return () => {
        HTMLElement.prototype.getBoundingClientRect = original
      }
    }

    it('keeps no typing box in the bar at the foot of the page, only the count and Next', async () => {
      const { user } = await open()
      expect(screen.getByRole('button', { name: /^next$/i })).toBeInTheDocument()
      expect(screen.getByText(/4 things to complete/i)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /company number, required/i }))
      // The only boxes to type in are the box itself or its popover, never the bar.
      const bar = screen.getByText(/things to complete/i).closest('div')?.parentElement as HTMLElement
      expect(within(bar).queryByRole('textbox')).toBeNull()
    })

    it('types straight into a box that is big enough, saves on Enter and shows the value in the box', async () => {
      const restore = drawBoxesAt(300, 40)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /company number, required/i }))
        const box = document.getElementById('uploaded-field-company') as HTMLElement
        const input = within(box).getByRole('textbox', { name: /^company number/i })
        expect(input).toHaveFocus()
        expect(screen.queryByRole('dialog')).toBeNull()
        await user.type(input, '12345678')
        await user.keyboard('{Enter}')
        expect(putsTo('company')).toHaveLength(1)
        expect(JSON.parse(String((putsTo('company')[0] as [string, RequestInit])[1].body))).toEqual({ value: '12345678' })
        const closed = await screen.findByRole('button', { name: /company number, required, filled in: 12345678/i })
        expect(within(closed).getByText('12345678')).toBeInTheDocument()
        expect(screen.queryByRole('textbox', { name: /^company number/i })).toBeNull()
        await waitFor(() => expect(closed).toHaveFocus())
      } finally {
        restore()
      }
    })

    it('puts the old value back on Escape and saves nothing', async () => {
      const restore = drawBoxesAt(300, 40)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /company number, required/i }))
        const box = document.getElementById('uploaded-field-company') as HTMLElement
        await user.type(within(box).getByRole('textbox'), 'oops')
        await user.keyboard('{Escape}')
        expect(await screen.findByRole('button', { name: /company number, required, empty/i })).toBeInTheDocument()
        expect(putsTo('company').every((call) => JSON.parse(String((call as [string, RequestInit])[1].body)).value === '')).toBe(true)
      } finally {
        restore()
      }
    })

    it('saves when the person leaves a box they typed in', async () => {
      const restore = drawBoxesAt(300, 40)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /company number, required/i }))
        const box = document.getElementById('uploaded-field-company') as HTMLElement
        await user.type(within(box).getByRole('textbox'), 'ABC')
        await user.tab()
        await screen.findByRole('button', { name: /company number, required, filled in: ABC/i })
        expect(putsTo('company')).toHaveLength(1)
      } finally {
        restore()
      }
    })

    it('opens a popover beside a box that is too small to type in, with a label, an input of at least 16px and Done', async () => {
      const restore = drawBoxesAt(90, 20)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /company number, required/i }))
        const popover = await screen.findByRole('dialog', { name: /company number/i })
        const input = within(popover).getByRole('textbox', { name: /^company number/i })
        expect(input).toHaveFocus()
        // A hidden element cannot take focus in a browser (jsdom does not check), so it must not be hidden.
        expect(popover.style.visibility).not.toBe('hidden')
        expect(popover.style.display).not.toBe('none')
        expect(input.className).toMatch(/text-base/)
        await user.type(input, '999')
        await user.click(within(popover).getByRole('button', { name: /^done$/i }))
        expect(screen.queryByRole('dialog')).toBeNull()
        await screen.findByRole('button', { name: /company number, required, filled in: 999/i })
        expect(putsTo('company')).toHaveLength(1)
      } finally {
        restore()
      }
    })

    it('saves and closes the popover on Enter, and on pressing outside it', async () => {
      const restore = drawBoxesAt(90, 20)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /company number, required/i }))
        await user.type(await screen.findByRole('textbox', { name: /^company number/i }), '111{Enter}')
        expect(screen.queryByRole('dialog')).toBeNull()
        await screen.findByRole('button', { name: /company number, required, filled in: 111/i })

        await user.click(screen.getByRole('button', { name: /VAT number, required/i }))
        await user.type(await screen.findByRole('textbox', { name: /^VAT number/i }), 'GB1')
        await user.click(screen.getByText(/this link is personal to you/i))
        expect(screen.queryByRole('dialog')).toBeNull()
        await screen.findByRole('button', { name: /VAT number, required, filled in: GB1/i })
        expect(putsTo('vat')).toHaveLength(1)
      } finally {
        restore()
      }
    })

    it('cancels the popover on Escape without keeping what was typed', async () => {
      const restore = drawBoxesAt(90, 20)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /company number, required/i }))
        await user.type(await screen.findByRole('textbox', { name: /^company number/i }), 'nope{Escape}')
        expect(screen.queryByRole('dialog')).toBeNull()
        await screen.findByRole('button', { name: /company number, required, empty/i })
      } finally {
        restore()
      }
    })

    it('Next opens the first unfilled box in the new way, and the next press moves on', async () => {
      const { user } = await open()
      await user.click(screen.getByRole('button', { name: /^next$/i }))
      const first = await screen.findByRole('textbox', { name: /^company number/i })
      expect(first).toHaveFocus()
      await user.type(first, '1{Enter}')
      await user.click(screen.getByRole('button', { name: /^next$/i }))
      expect(await screen.findByRole('textbox', { name: /^VAT number/i })).toHaveFocus()
      expect(screen.queryByRole('textbox', { name: /^company number/i })).toBeNull()
    })

    it('Next puts the keyboard in the popover input of a small box', async () => {
      const restore = drawBoxesAt(60, 20)
      try {
        const { user } = await open()
        await user.click(screen.getByRole('button', { name: /^next$/i }))
        const popover = await screen.findByRole('dialog')
        const input = within(popover).getByRole('textbox', { name: /^company number/i })
        expect(input).toHaveFocus()
        expect(document.activeElement?.tagName).toBe('INPUT')
        expect(popover.style.visibility).not.toBe('hidden')
      } finally {
        restore()
      }
    })

    it('shows the "could not save" notice only until a later save works', async () => {
      let fail = true
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/sign/tok/fields') return respond(200, { success: true, fields: standardFields(), agreedText: 'x', party: {} })
        if (url.startsWith('/api/sign/tok/fields/') && init?.method === 'PUT') {
          return fail ? respond(500, { success: false }) : respond(200, { success: true, savedAt: '2026-12-04T10:00:00.000Z' })
        }
        return respond(404, { success: false })
      })
      const { user } = await open()
      await user.click(screen.getByRole('button', { name: /company number, required/i }))
      await user.type(await screen.findByRole('textbox', { name: /^company number/i }), '5{Enter}')
      expect(await screen.findByText(/we could not save "Company number"/i)).toBeInTheDocument()
      // The value is still in the box.
      await screen.findByRole('button', { name: /company number, required, filled in: 5/i })

      fail = false
      await user.click(screen.getByRole('button', { name: /company number, required/i }))
      await user.type(await screen.findByRole('textbox', { name: /^company number/i }), '6{Enter}')
      await waitFor(() => expect(screen.queryByText(/we could not save/i)).toBeNull())
    })
  })

  describe('the signature chooser beside its box', () => {
    let staged: string[]
    beforeEach(() => {
      staged = []
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/sign/tok/signature-image') {
          staged.push(String(init?.method))
          return respond(200, { success: true, sha256: 'a'.repeat(64) })
        }
        if (url.startsWith('/api/sign/tok/fields/')) return respond(200, { success: true, savedAt: '2026-12-04T10:00:00.000Z' })
        return respond(url === '/api/sign/tok/fields' ? 200 : 404, url === '/api/sign/tok/fields' ? { success: true, fields: standardFields(), agreedText: 'x', party: {} } : { success: false })
      })
    })

    const box = (): HTMLElement => screen.getByRole('button', { name: /signature, required|your signature, chosen/i })
    const dialog = (): HTMLElement => screen.getByRole('dialog', { name: /your signature/i })

    it('has no "Your signature" card below the document any more', async () => {
      await open()
      expect(screen.queryByText(/choose one way to sign/i)).toBeNull()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('opens beside the box when it is pressed, does not scroll to a card, and puts focus inside', async () => {
      const { user } = await open()
      ;(Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mockClear()
      await user.click(box())
      const panel = await screen.findByRole('dialog', { name: /your signature/i })
      expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
      expect(panel).toHaveAttribute('data-placement')
      expect(panel.style.visibility).not.toBe('hidden')
      const name = within(panel).getByRole('textbox', { name: /your full legal name/i })
      await waitFor(() => expect(name).toHaveFocus())
      expect(within(panel).getByRole('button', { name: /^type it$/i })).toHaveAttribute('aria-pressed', 'true')
      expect(name.className).toMatch(/text-base/)
    })

    it('opens when Next reaches the signature, and keeps Tab inside', async () => {
      const { user } = await open()
      // Two required text boxes come first, then the signature.
      for (let step = 0; step < 3; step += 1) {
        await user.click(screen.getByRole('button', { name: /^next$/i }))
        const text = screen.queryByRole('textbox', { name: /^(company|VAT) number/i })
        if (text) await user.type(text, 'x{Enter}')
      }
      const panel = await screen.findByRole('dialog', { name: /your signature/i })
      const focusable = within(panel).getAllByRole('button')
      focusable[focusable.length - 1].focus()
      await user.tab()
      expect(panel.contains(document.activeElement)).toBe(true)
      await user.tab({ shift: true })
      expect(panel.contains(document.activeElement)).toBe(true)
    })

    it('applies a typed signature: closes, shows it in the box, and keeps the name in step with Finish and sign', async () => {
      const { user } = await open()
      await user.click(box())
      const panel = dialog()
      const use = within(panel).getByRole('button', { name: /use this signature/i })
      expect(use).toBeDisabled()
      await user.type(within(panel).getByRole('textbox', { name: /your full legal name/i }), 'Sam Example')
      expect(within(panel).getByTestId('typed-signature')).toHaveTextContent('Sam Example')
      await user.click(use)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByLabelText(/your full legal name/i)).toHaveValue('Sam Example')
      expect(within(box()).getByTestId('typed-signature')).toHaveTextContent('Sam Example')
      expect(screen.getByText(/2 things to complete/i)).toBeInTheDocument()
      await waitFor(() => expect(box()).toHaveFocus())
    })

    const upload = async (user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> => {
      const input = document.querySelector('input[type="file"]') as HTMLInputElement
      await user.upload(input, new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' }))
    }

    it('only previews a picture until Use this signature, then sends it once and closes', async () => {
      const { user } = await open()
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^upload an image$/i }))
      await upload(user, 'a.png')
      const use = await within(dialog()).findByRole('button', { name: /use this signature/i })
      await waitFor(() => expect(use).toBeEnabled())
      // Nothing has gone to the server yet.
      expect(staged).toEqual([])
      await user.click(use)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(staged).toEqual(['POST'])
      expect(box().querySelector('img')).not.toBeNull()
    })

    it('cancelling a replacement never touches the server and keeps the applied picture', async () => {
      const { user } = await open()
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^upload an image$/i }))
      await upload(user, 'a.png')
      await user.click(await within(dialog()).findByRole('button', { name: /use this signature/i }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(staged).toHaveLength(1)
      const appliedSrc = box().querySelector('img')?.getAttribute('src')

      // Reopen, pick B, then cancel both ways.
      for (const cancel of ['escape', 'outside']) {
        await user.click(box())
        await user.click(within(dialog()).getByRole('button', { name: /choose another image/i }))
        await upload(user, 'b.png')
        await within(dialog()).findByRole('img', { name: /picture of your signature/i })
        if (cancel === 'escape') await user.keyboard('{Escape}')
        else await user.click(screen.getByText(/this link is personal to you/i))
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(staged).toHaveLength(1)
        expect(box().querySelector('img')?.getAttribute('src')).toBe(appliedSrc)
      }

      // Applying B sends exactly one more.
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /choose another image/i }))
      await upload(user, 'b.png')
      await user.click(await within(dialog()).findByRole('button', { name: /use this signature/i }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(staged).toHaveLength(2)
    })

    it('shows a refusal in the popover, keeps it open and leaves the earlier choice in place', async () => {
      const { user } = await open()
      await signTyped(user, 'Sam Example')
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^upload an image$/i }))
      fetchMock.mockImplementation(async (url: string) =>
        url === '/api/sign/tok/signature-image'
          ? respond(422, { success: false, error: { code: 'INVALID', message: 'That picture could not be read.' } })
          : respond(200, { success: true, savedAt: 'x' })
      )
      await upload(user, 'a.png')
      await user.click(await within(dialog()).findByRole('button', { name: /use this signature/i }))
      expect(await within(dialog()).findByText('That picture could not be read.')).toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(within(box()).getByTestId('typed-signature')).toHaveTextContent('Sam Example')
    })

    it('refuses an image over 2 MB with the usual message and stages nothing', async () => {
      const { user } = await open()
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^upload an image$/i }))
      const input = document.querySelector('input[type="file"]') as HTMLInputElement
      const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' })
      await user.upload(input, big)
      expect(await within(dialog()).findByText(/over 2 MB/i)).toBeInTheDocument()
      expect(staged).toEqual([])
    })

    it('has a drawing area of at least 280 x 120 (jsdom cannot draw, so the pad is checked by its size classes)', async () => {
      const { user } = await open()
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^draw it$/i }))
      const canvas = within(dialog()).getByRole('img', { name: /drawing area/i })
      // h-40 is 160px tall and the panel gives it its full width (min 320 less padding).
      expect(canvas.className).toMatch(/h-40/)
      expect(canvas.className).toMatch(/w-full/)
      expect(dialog().getAttribute('data-placement')).not.toBeNull()
    })

    it('Escape or pressing outside closes it and leaves the earlier choice alone', async () => {
      const { user } = await open()
      await signTyped(user, 'Sam Example')
      // Reopen on the current choice, switch to Upload, then cancel.
      await user.click(box())
      expect(within(dialog()).getByRole('button', { name: /^type it$/i })).toHaveAttribute('aria-pressed', 'true')
      await user.click(within(dialog()).getByRole('button', { name: /^upload an image$/i }))
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(within(box()).getByTestId('typed-signature')).toHaveTextContent('Sam Example')
      await waitFor(() => expect(box()).toHaveFocus())

      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^upload an image$/i }))
      await user.click(screen.getByText(/this link is personal to you/i))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(within(box()).getByTestId('typed-signature')).toHaveTextContent('Sam Example')
    })

    it('cancelling a first-time open leaves no way of signing chosen, and "still to do" says so', async () => {
      const { user } = await open()
      await user.click(box())
      await user.click(within(dialog()).getByRole('button', { name: /^draw it$/i }))
      await user.keyboard('{Escape}')
      expect(screen.getByText(/still to do:.*choose how to sign/i)).toBeInTheDocument()
    })
  })

  it('the upload button opens the file chooser (a click on the hidden file input)', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: /signature, required/i }))
    await user.click(screen.getByRole('button', { name: /^upload an image$/i }))
    const clicked: HTMLInputElement[] = []
    const spy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      clicked.push(this)
    })
    try {
      await user.click(screen.getByRole('button', { name: /^choose image$/i }))
    } finally {
      spy.mockRestore()
    }
    const fileInput = document.querySelector('input[type="file"]')
    expect(fileInput).not.toBeNull()
    expect(clicked).toContain(fileInput)
  })

  it('previews a typed name in the handwriting font', async () => {
    const { user } = await open()
    await signTyped(user, 'Sam Example')
    const previews = screen.getAllByTestId('typed-signature')
    expect(previews.length).toBeGreaterThan(0)
    for (const preview of previews) {
      expect(preview.className).toContain('font-signing')
      expect(preview).toHaveTextContent(/sam example|sign here/i)
    }
  })

  it('shows the confirmation only after the server accepts the signature', async () => {
    const { user } = await open()
    await signTyped(user, 'Sam Example')
    await user.click(screen.getByRole('checkbox', { name: /send me news/i }))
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
    await signTyped(user, 'Sam Example')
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
