import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

// pdf.js does not run in jsdom, so react-pdf is replaced by two stand-ins that record what they are asked to draw.
const documentProps: Array<Record<string, unknown>> = []
let documentOutcome: 'ok' | { error: Error } | { password: true } = 'ok'

vi.mock('react-pdf', () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
    documentProps.push(props)
    if (documentOutcome === 'ok') return <div data-testid="document">{props.children}</div>
    return <div data-testid="document-failed" />
  },
  Page: ({ pageNumber, width }: { pageNumber: number; width: number }) => (
    <div data-testid={`pdf-page-${pageNumber}`} data-width={width} />
  ),
}))

import { pdfjs } from 'react-pdf'
import { PdfPages } from '@/components/features/signing/uploaded/PdfPages'
import { copyBytesForPdfJs, pdfDocumentOptions, pdfLoadErrorMessage } from '@/components/features/signing/uploaded/pdfjs-setup'
import type { PageGeometry } from '@/lib/signing/uploads/types'

function page(n: number, width: number, height: number, rotation: PageGeometry['rotation'] = 0): PageGeometry {
  const rotated = rotation === 90 || rotation === 270
  return {
    page: n,
    cropBox: { x: 0, y: 0, width, height },
    rotation,
    width: rotated ? height : width,
    height: rotated ? width : height,
  }
}

const PAGES = [page(1, 595.28, 841.89), page(2, 841.89, 595.28), page(3, 595.28, 841.89, 90)]
const DATA = new Uint8Array([1, 2, 3, 4]).buffer

type Observed = { element: Element; options: IntersectionObserverInit | undefined; callback: IntersectionObserverCallback }
let observed: Observed[] = []

beforeEach(() => {
  documentProps.length = 0
  documentOutcome = 'ok'
  observed = []
  class FakeObserver {
    private readonly callback: IntersectionObserverCallback
    private readonly options: IntersectionObserverInit | undefined
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback
      this.options = options
    }
    observe(element: Element): void {
      observed.push({ element, options: this.options, callback: this.callback })
    }
    disconnect(): void {
      observed = observed.filter((entry) => entry.callback !== this.callback)
    }
    unobserve(): void {}
    takeRecords(): IntersectionObserverEntry[] { return [] }
  }
  vi.stubGlobal('IntersectionObserver', FakeObserver)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** Tell every observer with this margin that a page is (or is not) near the screen. */
function setIntersecting(pageNumber: number, margin: 'near' | 'exact', intersecting: boolean): void {
  const slot = document.querySelector(`[data-page="${pageNumber}"]`)
  for (const entry of observed.filter((o) => o.element === slot && (margin === 'exact' ? o.options?.rootMargin === '0px' : o.options?.rootMargin !== '0px'))) {
    act(() => entry.callback([{ isIntersecting: intersecting, target: slot } as IntersectionObserverEntry], {} as IntersectionObserver))
  }
}

describe('PdfPages', () => {
  it('makes one box per page at the aspect ratio of the displayed page', () => {
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    const boxes = PAGES.map((p) => document.querySelector(`[data-page="${p.page}"]`) as HTMLElement)
    expect(boxes.map((box) => [box.style.width, box.style.height])).toEqual([
      ['800px', '1131px'],
      ['800px', '566px'],
      // Stored portrait but turned 90 degrees: the box is landscape.
      ['800px', '566px'],
    ])
  })

  it('draws a page only when it is near the screen, and lets go of it when it scrolls away', () => {
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    expect(screen.queryByTestId('pdf-page-1')).toBeNull()
    expect(screen.queryByTestId('pdf-page-2')).toBeNull()

    setIntersecting(2, 'near', true)
    expect(screen.queryByTestId('pdf-page-1')).toBeNull()
    expect(screen.getByTestId('pdf-page-2').getAttribute('data-width')).toBe('800')

    setIntersecting(2, 'near', false)
    expect(screen.queryByTestId('pdf-page-2')).toBeNull()
  })

  it('leaves a margin of one page height so pages draw just before they scroll in', () => {
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    const margins = observed.filter((o) => (o.element as HTMLElement).dataset.page === '1').map((o) => o.options?.rootMargin)
    expect(margins).toContain('1131px 0px')
  })

  it('measures from the document\'s own scroll area only while that area scrolls, and follows a resize', () => {
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    expect(observed.every((o) => (o.options?.root ?? null) === null)).toBe(true)
    cleanup()

    // A marked pane that does not scroll (a small screen): the window stays the root, so pages are still drawn lazily.
    render(
      <div data-document-pane data-testid="pane">
        <PdfPages data={DATA} pages={PAGES} width={800} />
      </div>
    )
    const pane = screen.getByTestId('pane')
    expect(observed.length).toBeGreaterThan(0)
    expect(observed.every((o) => (o.options?.root ?? null) === null)).toBe(true)

    // The screen grows and the pane starts to scroll: every observer moves to it.
    pane.style.overflowY = 'auto'
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(observed.length).toBeGreaterThan(0)
    expect(observed.every((o) => o.options?.root === pane)).toBe(true)

    pane.style.overflowY = 'visible'
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(observed.every((o) => (o.options?.root ?? null) === null)).toBe(true)
  })

  it('draws every page when the browser has no IntersectionObserver', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    expect(screen.getAllByTestId(/pdf-page-/)).toHaveLength(3)
  })

  it('gives the overlay of each page the right pixel size', () => {
    const overlay = vi.fn((p: PageGeometry, size: { width: number; height: number }) => (
      <div data-testid={`overlay-${p.page}`} data-size={`${size.width}x${size.height}`} />
    ))
    render(<PdfPages data={DATA} pages={PAGES} width={600} renderOverlay={overlay} />)
    expect(screen.getByTestId('overlay-1').getAttribute('data-size')).toBe('600x849')
    expect(screen.getByTestId('overlay-2').getAttribute('data-size')).toBe('600x424')
    expect(screen.getByTestId('overlay-3').getAttribute('data-size')).toBe('600x424')
  })

  it('reports a page as visible once, when it scrolls into view', () => {
    const onPageVisible = vi.fn()
    render(<PdfPages data={DATA} pages={PAGES} width={800} onPageVisible={onPageVisible} />)
    setIntersecting(2, 'exact', true)
    setIntersecting(2, 'exact', true)
    expect(onPageVisible).toHaveBeenCalledTimes(1)
    expect(onPageVisible).toHaveBeenCalledWith(2)
  })

  it('turns canvas-only rendering on and hands pdf.js its own copy of the bytes', () => {
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    const props = documentProps[0] as { file: { data: Uint8Array }; options: unknown }
    expect(props.options).toBe(pdfDocumentOptions)
    expect(props.file.data).toBeInstanceOf(Uint8Array)
    expect(Array.from(props.file.data)).toEqual([1, 2, 3, 4])
    expect(props.file.data.buffer).not.toBe(DATA)
    expect(new Uint8Array(DATA)).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it('does not reload the document when the parent re-renders with the same bytes', () => {
    const { rerender } = render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    rerender(<PdfPages data={DATA} pages={PAGES} width={900} />)
    const files = documentProps.map((p) => p.file)
    expect(new Set(files).size).toBe(1)
  })

  it('reports a bad file in plain words and draws nothing', () => {
    const onLoadError = vi.fn()
    render(<PdfPages data={DATA} pages={PAGES} width={800} onLoadError={onLoadError} />)
    const props = documentProps[0] as { onLoadError: (e: Error) => void }
    documentOutcome = { error: new Error('x') }
    act(() => props.onLoadError(Object.assign(new Error('Invalid PDF structure.'), { name: 'InvalidPDFException' })))
    expect(onLoadError).toHaveBeenCalledWith('This file is not a valid PDF.')
    expect(screen.queryByTestId('document')).toBeNull()
  })

  it('reports a password protected file instead of asking in a browser prompt', () => {
    const onLoadError = vi.fn()
    render(<PdfPages data={DATA} pages={PAGES} width={800} onLoadError={onLoadError} />)
    const props = documentProps[0] as { onPassword: (callback: () => void, reason: number) => void }
    const callback = vi.fn()
    act(() => props.onPassword(callback, 1))
    expect(onLoadError).toHaveBeenCalledWith('This PDF is password protected. Remove the password and upload it again.')
    expect(callback).not.toHaveBeenCalled()
  })

  it('shows the message itself when nobody is listening', () => {
    render(<PdfPages data={DATA} pages={PAGES} width={800} />)
    const props = documentProps[0] as { onLoadError: (e: Error) => void }
    act(() => props.onLoadError(new Error('boom')))
    expect(screen.getByRole('alert').textContent).toBe('The document could not be shown. Try again, or upload it again.')
  })
})

describe('pdfjs-setup helpers', () => {
  it('points pdf.js at the worker bundled from our own pdfjs-dist, once, in the browser', () => {
    expect(pdfjs.GlobalWorkerOptions.workerSrc).toMatch(/pdf\.worker\.min/)
  })

  it('copies bytes without touching the original, and in a form pdf.js copies rather than transfers', () => {
    const original = new Uint8Array([9, 8, 7]).buffer
    const view = copyBytesForPdfJs(original)
    expect(Array.from(view)).toEqual([9, 8, 7])
    expect(view.byteLength).not.toBe(view.buffer.byteLength)
    expect(original.byteLength).toBe(3)
  })

  it('serves cMaps and fonts from our own origin, with no eval and no wasm', () => {
    expect(pdfDocumentOptions).toMatchObject({
      isEvalSupported: false,
      useWasm: false,
      cMapUrl: '/pdfjs/cmaps/',
      standardFontDataUrl: '/pdfjs/standard_fonts/',
    })
  })

  it('never shows the library wording', () => {
    expect(pdfLoadErrorMessage(Object.assign(new Error('x'), { name: 'PasswordException' }))).toMatch(/password/i)
    expect(pdfLoadErrorMessage(new Error('Setting up fake worker failed: "Failed to fetch"'))).toBe(
      'The document could not be shown. Try again, or upload it again.'
    )
    expect(pdfLoadErrorMessage('odd')).toBe('The document could not be shown. Try again, or upload it again.')
  })
})
