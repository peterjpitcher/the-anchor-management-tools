'use client'

import dynamic from 'next/dynamic'
import type { PdfPagesProps } from './PdfPages'

export type { PdfPagesProps }

/**
 * The only way other code loads the PDF viewer. `ssr: false` keeps react-pdf and pdf.js out of the
 * server build entirely: they need browser objects at import time.
 */
export const PdfPagesLazy = dynamic<PdfPagesProps>(() => import('./PdfPages').then((module) => module.PdfPages), {
  ssr: false,
  loading: () => (
    <p role="status" className="text-sm text-text-muted">
      Loading the document viewer
    </p>
  ),
})
