'use client'

import { useEffect, useState } from 'react'

export const PDF_LOAD_ERROR = 'The document could not be loaded'

export interface PdfBytesState {
  data: ArrayBuffer | null
  error: string | null
  loading: boolean
}

/**
 * Fetches a same-origin PDF once and keeps the bytes in memory. Each fetch of a signer's document
 * route counts as the document being served, so the effect depends on `url` alone: a re-render
 * never fetches again. The fetch starts on the next tick, so React's development double-mount
 * (effect, cleanup, effect) cancels the first one before it is sent.
 */
export function usePdfBytes(url: string): PdfBytesState {
  const [state, setState] = useState<PdfBytesState>({ data: null, error: null, loading: true })

  useEffect(() => {
    const controller = new AbortController()
    setState({ data: null, error: null, loading: true })

    async function load(): Promise<void> {
      try {
        const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.arrayBuffer()
        if (data.byteLength === 0) throw new Error('Empty response')
        if (!controller.signal.aborted) setState({ data, error: null, loading: false })
      } catch {
        if (controller.signal.aborted) return
        setState({ data: null, error: PDF_LOAD_ERROR, loading: false })
      }
    }

    const timer = setTimeout(() => {
      void load()
    }, 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [url])

  return state
}
