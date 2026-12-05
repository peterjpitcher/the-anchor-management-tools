import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { DraftField, DraftRecipient } from '@/lib/signing/uploads/types'
import { draft, field, recipient } from './fixtures'

vi.mock('@/components/features/signing/uploaded/usePdfBytes', () => ({
  usePdfBytes: () => ({ data: new ArrayBuffer(8), error: null, loading: false }),
}))
vi.mock('@/components/features/signing/uploaded/PdfPagesLazy', () => ({
  PdfPagesLazy: ({ pages, renderOverlay }: { pages: Array<{ page: number }>; renderOverlay?: (p: unknown, s: unknown) => React.ReactNode }) => (
    <div>{pages.map((p) => <div key={p.page}>{renderOverlay?.(p, { width: 500, height: 700 })}</div>)}</div>
  ),
}))
vi.mock('@/components/features/signing/uploaded/FieldCanvas', () => ({
  FieldCanvas: ({ tool, onPlace, page, fields }: {
    tool: { type: string; recipientKey: string; label: string | null } | null
    onPlace: (f: DraftField) => void
    page: number
    fields: DraftField[]
  }) => (
    <div>
      <span>{`page ${page} has ${fields.length}`}</span>
      <button
        type="button"
        onClick={() =>
          tool &&
          onPlace({
            id: `placed-${page}-${tool.type}`,
            recipientKey: tool.recipientKey,
            type: tool.type as DraftField['type'],
            label: tool.label,
            required: false,
            page,
            x: 0.1,
            y: 0.1,
            width: 0.2,
            height: 0.05,
            value: null,
          })
        }
      >
        {`click page ${page}`}
      </button>
    </div>
  ),
}))

import { FieldPlacementStep } from '@/components/features/signing/uploaded/wizard/FieldPlacementStep'

const original = window.matchMedia

afterEach(() => {
  window.matchMedia = original
})

function setup(recipients: DraftRecipient[], fields: DraftField[]) {
  const onFieldsAction = vi.fn()
  const onContinue = vi.fn()
  const onBack = vi.fn()
  render(
    <FieldPlacementStep
      draft={draft({ recipients, fields })}
      recipients={recipients}
      fields={fields}
      ownerHasSavedSignature
      onFieldsAction={onFieldsAction}
      onBack={onBack}
      onContinue={onContinue}
    />
  )
  return { onFieldsAction, onContinue, onBack }
}

describe('FieldPlacementStep', () => {
  it('gives the settings and the document their own scroll areas on a large screen, inside a workspace one screen tall', () => {
    // A sticky settings column never worked here: the Card around the step clips its content, so
    // the column scrolled away with the pages. Each side now scrolls inside a bounded workspace.
    setup([recipient('a', { name: 'Sam', order: 1 })], [field('f1', { recipientKey: 'a' })])
    const documentPane = document.body.querySelector('[data-document-pane]')
    const workspace = documentPane?.parentElement
    const settingsPane = workspace?.firstElementChild
    expect(documentPane).not.toBeNull()
    expect(settingsPane).not.toBe(documentPane)
    expect(settingsPane?.textContent).toContain('What goes there?')
    for (const pane of [settingsPane, documentPane]) {
      expect(pane?.classList.contains('lg:overflow-y-auto')).toBe(true)
      expect(pane?.classList.contains('min-h-0')).toBe(true)
    }
    expect(workspace?.classList.contains('lg:h-[calc(100dvh-20rem)]')).toBe(true)
    expect(document.body.querySelector('[class*="lg:sticky"]')).toBeNull()
  })

  it('keeps Continue off until every signer has a signature field, and says why', () => {
    const people = [recipient('a', { name: 'Sam', order: 1 }), recipient('b', { name: 'Kim', order: 2 })]
    const { onContinue } = setup(people, [field('f1', { recipientKey: 'a' })])
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(screen.getByText('Kim needs at least one signature field.')).toBeInTheDocument()
    expect(screen.queryByText('Sam needs at least one signature field.')).not.toBeInTheDocument()
    expect(onContinue).not.toHaveBeenCalled()
  })

  it('warns about a missing date field without blocking', () => {
    const { onContinue } = setup([recipient('a', { name: 'Sam' })], [field('f1', { recipientKey: 'a' })])
    const button = screen.getByRole('button', { name: 'Continue' })
    expect(button).toBeEnabled()
    expect(screen.getByText(/Sam has no date field/)).toBeInTheDocument()
    fireEvent.click(button)
    expect(onContinue).toHaveBeenCalledTimes(1)
  })

  it('lists what each person has', () => {
    setup([recipient('a', { name: 'Sam' })], [field('f1', { recipientKey: 'a' })])
    expect(screen.getByText(/1 signature, no date field/)).toBeInTheDocument()
  })

  it('places a chosen field type for the chosen person, and signatures are always required', () => {
    const { onFieldsAction } = setup([recipient('a', { name: 'Sam' })], [])
    fireEvent.click(screen.getByRole('button', { name: 'Signature' }))
    fireEvent.click(screen.getByRole('button', { name: 'click page 1' }))
    expect(onFieldsAction).toHaveBeenCalledWith({
      type: 'add',
      field: expect.objectContaining({ type: 'signature', recipientKey: 'a', required: true, page: 1 }),
    })
  })

  it('gives a text field its chosen label and the required choice', () => {
    const { onFieldsAction } = setup([recipient('a', { name: 'Sam' })], [])
    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'VAT number' } })
    fireEvent.click(screen.getByRole('switch', { name: 'They must fill this in' }))
    fireEvent.click(screen.getByRole('button', { name: 'click page 2' }))
    expect(onFieldsAction).toHaveBeenCalledWith({
      type: 'add',
      field: expect.objectContaining({ type: 'text', label: 'VAT number', required: true, page: 2 }),
    })
  })

  it('does nothing when no field type is chosen', () => {
    const { onFieldsAction } = setup([recipient('a')], [])
    fireEvent.click(screen.getByRole('button', { name: 'click page 1' }))
    expect(onFieldsAction).not.toHaveBeenCalled()
  })

  it('deletes the selected field', () => {
    const f = field('placed-1-signature', { recipientKey: 'a' })
    const { onFieldsAction } = setup([recipient('a')], [f])
    fireEvent.click(screen.getByRole('button', { name: 'Signature' }))
    fireEvent.click(screen.getByRole('button', { name: 'click page 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Field' }))
    expect(onFieldsAction).toHaveBeenLastCalledWith({ type: 'delete', id: 'placed-1-signature' })
  })

  it('shows the larger-screen message on a small screen, with a way back', () => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia
    const { onBack } = setup([recipient('a')], [])
    expect(screen.getByText('Placing fields needs a larger screen')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Signature' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to Who Signs' }))
    expect(onBack).toHaveBeenCalled()
  })
})
