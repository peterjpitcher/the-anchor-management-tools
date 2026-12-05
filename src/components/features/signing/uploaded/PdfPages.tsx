'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Document, Page } from 'react-pdf'
import type { PageGeometry } from '@/lib/signing/uploads/types'
import { cn } from '@/lib/utils'
import { pageHeightForWidth } from './canvas-math'
import { copyBytesForPdfJs, ensurePdfWorker, pdfDocumentOptions, pdfLoadErrorMessage } from './pdfjs-setup'

ensurePdfWorker()

export interface PdfPagesProps {
  /** The bytes, fetched once by the caller and kept in memory (a copy is passed to pdf.js, which detaches what it is given). */
  data: ArrayBuffer
  pages: PageGeometry[]
  /** Pixel width of the page column. Pages keep the aspect ratio of PageGeometry. */
  width: number
  renderOverlay?: (page: PageGeometry, pixelSize: { width: number; height: number }) => React.ReactNode
  onPageVisible?: (page: number) => void
  onLoadError?: (message: string) => void
}

/**
 * The scroll area the pages sit in, if they have one of their own right now. The wizard marks
 * its document side `data-document-pane`, but that side only scrolls on a large screen: on a
 * small one it is as tall as the whole document and the window scrolls, so it must not count.
 */
function scrollPaneOf(element: HTMLElement): HTMLElement | null {
  const pane = element.closest<HTMLElement>('[data-document-pane]')
  if (!pane) return null
  const overflowY = window.getComputedStyle(pane).overflowY
  return overflowY === 'auto' || overflowY === 'scroll' ? pane : null
}

/**
 * True while the element is inside the root margin. Without IntersectionObserver every page counts as visible.
 *
 * Where the pages sit in a scroll area of their own, that area is the root: a margin measured
 * from the window stops at the area's edge, so pages would only draw once they were already on
 * show. Everywhere else the root is the window. The choice is made again when the window is
 * resized, because the scroll area comes and goes with the screen width.
 */
function useNearViewport(ref: React.RefObject<HTMLElement | null>, rootMargin: string): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  const [root, setRoot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const choose = (): void => setRoot(scrollPaneOf(element))
    choose()
    window.addEventListener('resize', choose)
    return () => window.removeEventListener('resize', choose)
  }, [ref])
  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1]
        if (last) setNear(last.isIntersecting)
      },
      { root, rootMargin }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, root, rootMargin])
  return near
}

interface PageSlotProps {
  geometry: PageGeometry
  width: number
  height: number
  renderOverlay: PdfPagesProps['renderOverlay']
  onPageVisible: PdfPagesProps['onPageVisible']
}

function PageSlot({ geometry, width, height, renderOverlay, onPageVisible }: PageSlotProps): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  // One page of margin above and below: pages draw just before they scroll in and free their
  // canvas once they are a page away, so a long file never holds a hundred canvases.
  const near = useNearViewport(ref, `${height}px 0px`)
  const inView = useNearViewport(ref, '0px')
  const reported = useRef(false)

  useEffect(() => {
    if (inView && !reported.current) {
      reported.current = true
      onPageVisible?.(geometry.page)
    }
    if (!inView) reported.current = false
  }, [inView, geometry.page, onPageVisible])

  return (
    <div
      ref={ref}
      data-page={geometry.page}
      data-rendered={near ? 'true' : 'false'}
      className="relative mx-auto overflow-hidden border border-border bg-surface shadow-xs"
      style={{ width, height }}
    >
      {near ? (
        <Page
          pageNumber={geometry.page}
          width={width}
          renderTextLayer={false}
          renderAnnotationLayer={false}
          loading={null}
        />
      ) : null}
      {renderOverlay ? renderOverlay(geometry, { width, height }) : null}
    </div>
  )
}

/**
 * Every page of a PDF, one under another, drawn on canvases only. Each page has a box of its
 * final size from the start (from PageGeometry, which is the displayed size after rotation and
 * crop), so the layout does not jump while pages draw. Load failures go to `onLoadError` with a
 * plain message; without that callback the message is shown in place of the pages.
 */
export function PdfPages({ data, pages, width, renderOverlay, onPageVisible, onLoadError }: PdfPagesProps): React.ReactElement {
  const [error, setError] = useState<string | null>(null)
  const file = useMemo(() => ({ data: copyBytesForPdfJs(data) }), [data])

  function fail(reason: unknown): void {
    const message = pdfLoadErrorMessage(reason)
    setError(message)
    onLoadError?.(message)
  }

  if (error) {
    return onLoadError ? <></> : (
      <p role="alert" className="text-sm text-danger-fg">
        {error}
      </p>
    )
  }

  return (
    <Document
      file={file}
      options={pdfDocumentOptions}
      loading={<p className="text-sm text-text-muted">Loading the document</p>}
      error={null}
      noData={null}
      onLoadError={fail}
      onSourceError={fail}
      // A password prompt must never be left hanging, and never uses the browser's own prompt.
      onPassword={(_callback, reason) => fail(Object.assign(new Error(`password ${reason}`), { name: 'PasswordException' }))}
      className={cn('flex flex-col gap-4')}
    >
      {pages.map((geometry) => (
        <PageSlot
          key={geometry.page}
          geometry={geometry}
          width={width}
          height={pageHeightForWidth(geometry, width)}
          renderOverlay={renderOverlay}
          onPageVisible={onPageVisible}
        />
      ))}
    </Document>
  )
}
