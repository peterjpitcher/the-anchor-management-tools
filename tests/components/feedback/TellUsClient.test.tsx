import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { TellUsClient } from '@/app/(feedback)/feedback/tell-us/TellUsClient'

/**
 * The redesign is styling only, so these tests pin behaviour and the accessible
 * surface rather than appearance: the honeypot, the disclosure wiring, the
 * validation rules and the alert role on inline errors.
 */
// jsdom has the <dialog> element but not showModal() or close(), so stand in for them.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

describe('TellUsClient', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  function renderForm(): void {
    render(<TellUsClient src={null} />)
  }

  it('renders the intro copy verbatim under a single h1', () => {
    renderForm()

    expect(screen.getByText('The Anchor')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { level: 1, name: "We're sorry it wasn't quite right" })
    ).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
  })

  it('never renders a second <main>: the shell owns the only one', () => {
    const { container } = render(<TellUsClient src={null} />)
    expect(container.querySelector('main')).toBeNull()
  })

  it('keeps the off-screen honeypot hidden from assistive tech but present', () => {
    const { container } = render(<TellUsClient src={null} />)
    const honeypot = container.querySelector('#company')

    expect(honeypot).not.toBeNull()
    expect(honeypot).toHaveAttribute('tabindex', '-1')
    expect(honeypot?.closest('[aria-hidden="true"]')).not.toBeNull()
    // aria-hidden takes it out of the accessibility tree, so no screen reader
    // offers it, while the field is still posted with the form.
    expect(screen.queryByRole('textbox', { name: 'Company' })).toBeNull()
  })

  it('names the star buttons by the question in one group, not two nested ones', () => {
    renderForm()

    const groups = screen.getAllByRole('group')
    const ratingGroups = groups.filter((group) => group.querySelector('button[aria-label="1 star"]'))
    expect(ratingGroups).toHaveLength(1)
    expect(ratingGroups[0]).toHaveAccessibleName('How would you rate your visit?')
    expect(screen.getByRole('button', { name: '1 star' }).parentElement).toBe(ratingGroups[0])
  })

  it('keeps the sr-only label on the comments box', () => {
    renderForm()
    const comments = screen.getByLabelText('Tell us what happened')

    expect(comments.tagName).toBe('TEXTAREA')
    expect(comments).toHaveAttribute('rows', '5')
  })

  it('wires the contact disclosure with aria-expanded and aria-controls', async () => {
    const user = userEvent.setup()
    renderForm()

    const toggle = screen.getByRole('button', {
      name: "Add your contact details if you'd like us to follow up",
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', 'contact-details')
    expect(screen.queryByLabelText('Name')).toBeNull()

    await user.click(toggle)

    expect(screen.getByRole('button', { name: 'Hide contact details' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByLabelText('Name')).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByLabelText('Phone')).toBeInTheDocument()
    expect(
      screen.getByLabelText(
        "Leave your details only if you're happy for us to contact you about your feedback."
      )
    ).toHaveAttribute('type', 'checkbox')
  })

  it('disables the submit until a rating is chosen', async () => {
    const user = userEvent.setup()
    renderForm()

    const submit = screen.getByRole('button', { name: 'Send feedback' })
    expect(submit).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '4 stars' }))
    expect(submit).toBeEnabled()
  })

  it('reports an invalid email in a role="alert" banner and does not post', async () => {
    const user = userEvent.setup()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    renderForm()

    await user.click(screen.getByRole('button', { name: '2 stars' }))
    await user.click(
      screen.getByRole('button', { name: "Add your contact details if you'd like us to follow up" })
    )
    // `sam@anchor` is valid to the browser's own `type="email"` check, which
    // would otherwise block submission before EMAIL_PATTERN ever runs, but it
    // has no dot in the domain so the app's stricter pattern rejects it.
    await user.type(screen.getByLabelText('Email'), 'sam@anchor')
    await user.click(screen.getByRole('button', { name: 'Send feedback' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Please enter a valid email address.'
    )
    expect(fetchMock).not.toHaveBeenCalled()

    vi.unstubAllGlobals()
  })

  it('requires consent when contact details are given', async () => {
    const user = userEvent.setup()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    renderForm()

    await user.click(screen.getByRole('button', { name: '1 star' }))
    await user.click(
      screen.getByRole('button', { name: "Add your contact details if you'd like us to follow up" })
    )
    await user.type(screen.getByLabelText('Name'), 'Sam')
    await user.click(screen.getByRole('button', { name: 'Send feedback' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tick the box so we can contact you, or clear your details.'
    )
    expect(fetchMock).not.toHaveBeenCalled()

    vi.unstubAllGlobals()
  })

  it('posts with an idempotency key and the source when the form is valid', async () => {
    const user = userEvent.setup()
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    render(<TellUsClient src="sms" visitToken="visit-token" />)

    await user.click(screen.getByRole('button', { name: '5 stars' }))
    await user.type(screen.getByLabelText('Tell us what happened'), 'The wait was long.')
    await user.click(screen.getByRole('button', { name: 'Send feedback' }))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/feedback')
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/)
    expect(JSON.parse(init.body as string)).toMatchObject({
      rating: 5,
      comments: 'The wait was long.',
      contactConsent: false,
      src: 'sms',
      v: 'visit-token',
    })

    vi.unstubAllGlobals()
  })

  describe('Google review pop-up', () => {
    it('opens for 4 and 5 stars, linking to Google in a new tab', async () => {
      const user = userEvent.setup()
      renderForm()

      await user.click(screen.getByRole('button', { name: '5 stars' }))

      const dialog = screen.getByRole('dialog', { name: 'Thank you' })
      expect(dialog).toHaveAccessibleDescription(
        "If you've enjoyed your meal with us, please leave your review on Google."
      )
      const google = screen.getByRole('link', { name: 'Leave a Google review' })
      expect(google).toHaveAttribute('href', expect.stringContaining('search.google.com/local/writereview'))
      expect(google).toHaveAttribute('target', '_blank')
      expect(google).toHaveFocus()
    })

    it('stays shut for 1 to 3 stars', async () => {
      const user = userEvent.setup()
      renderForm()

      for (const name of ['1 star', '2 stars', '3 stars']) {
        await user.click(screen.getByRole('button', { name }))
      }

      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('closes with "Not now" or Escape, keeps the rating, and does not come back', async () => {
      const user = userEvent.setup()
      renderForm()

      await user.click(screen.getByRole('button', { name: '4 stars' }))
      await user.click(screen.getByRole('button', { name: 'Not now, carry on here' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('button', { name: 'Send feedback' })).toBeEnabled()

      await user.click(screen.getByRole('button', { name: '2 stars' }))
      await user.click(screen.getByRole('button', { name: '5 stars' }))
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('closes when the guest taps the dimmed page outside the card', async () => {
      const user = userEvent.setup()
      renderForm()

      await user.click(screen.getByRole('button', { name: '5 stars' }))
      await user.click(screen.getByRole('dialog'))

      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('closes just after the Google link is clicked', async () => {
      const user = userEvent.setup()
      renderForm()

      await user.click(screen.getByRole('button', { name: '5 stars' }))
      fireEvent.click(screen.getByRole('link', { name: 'Leave a Google review' }))
      expect(screen.getByRole('dialog')).toBeInTheDocument()

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('closes on Escape', async () => {
      const user = userEvent.setup()
      renderForm()

      await user.click(screen.getByRole('button', { name: '5 stars' }))
      // The browser turns Escape into a cancel event on the open dialog; jsdom does not.
      fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))

      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})
