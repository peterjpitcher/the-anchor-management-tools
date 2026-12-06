'use client'

import { pdfjs } from 'react-pdf'

/**
 * The one place pdf.js is configured. Everything it loads comes from our own origin, because the
 * content security policy allows no other third party: the worker is bundled from our own copy of
 * pdfjs-dist (the same version as react-pdf uses, so the two never disagree), and the character maps
 * and standard fonts are the copies in public/pdfjs/.
 *
 * Only ever imported by modules that are themselves loaded client-side (PdfPagesLazy,
 * `ssr: false`), so the server build never evaluates pdf.js.
 */

let workerConfigured = false

/** Point pdf.js at its worker, once. Does nothing outside a browser. */
export function ensurePdfWorker(): void {
  if (typeof window === 'undefined' || workerConfigured) return
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()
  workerConfigured = true
}

/**
 * Defined once, outside any component: react-pdf reloads the document when this object changes.
 * No eval and no wasm, because the production policy allows neither.
 */
export const pdfDocumentOptions = {
  isEvalSupported: false,
  useWasm: false,
  cMapUrl: '/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/pdfjs/standard_fonts/',
} as const

/**
 * Bytes for pdf.js. pdf.js transfers a Uint8Array that spans its whole buffer to its worker, which
 * detaches it, so a second load (React's development double-mount, a retry) would find nothing.
 * A view over a buffer one byte longer is copied by pdf.js instead of transferred, and the
 * caller's ArrayBuffer is never touched.
 */
export function copyBytesForPdfJs(data: ArrayBuffer): Uint8Array {
  const padded = new Uint8Array(data.byteLength + 1)
  padded.set(new Uint8Array(data))
  return padded.subarray(0, data.byteLength)
}

/** A plain-English message for a pdf.js failure. Never exposes the library's own wording. */
export function pdfLoadErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  if (name === 'PasswordException') return 'This PDF is password protected. Remove the password and upload it again.'
  if (name === 'InvalidPDFException') return 'This file is not a valid PDF.'
  return 'The document could not be shown. Try again, or upload it again.'
}
