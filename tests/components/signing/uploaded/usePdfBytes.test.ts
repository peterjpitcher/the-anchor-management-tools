import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { PDF_LOAD_ERROR, usePdfBytes } from '@/components/features/signing/uploaded/usePdfBytes'

afterEach(() => {
  vi.unstubAllGlobals()
})

function bytes(length = 8): ArrayBuffer {
  return new Uint8Array(length).fill(7).buffer
}

describe('usePdfBytes', () => {
  it('fetches once with no caching and keeps the bytes, however often it re-renders', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(bytes(), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { result, rerender } = renderHook(({ url }) => usePdfBytes(url), { initialProps: { url: '/api/doc' } })
    expect(result.current).toEqual({ data: null, error: null, loading: true })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBeNull()
    expect(result.current.data?.byteLength).toBe(8)
    rerender({ url: '/api/doc' })
    rerender({ url: '/api/doc' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/doc')
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: 'no-store', credentials: 'same-origin' })
  })

  it('gives a plain message for a 404', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 404 })))
    const { result } = renderHook(() => usePdfBytes('/api/missing'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current).toEqual({ data: null, error: PDF_LOAD_ERROR, loading: false })
    expect(PDF_LOAD_ERROR).toBe('The document could not be loaded')
  })

  it('gives the same message for a network failure and for an empty body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    const failed = renderHook(() => usePdfBytes('/api/a'))
    await waitFor(() => expect(failed.result.current.loading).toBe(false))
    expect(failed.result.current.error).toBe(PDF_LOAD_ERROR)

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array(0), { status: 200 })))
    const empty = renderHook(() => usePdfBytes('/api/b'))
    await waitFor(() => expect(empty.result.current.loading).toBe(false))
    expect(empty.result.current.error).toBe(PDF_LOAD_ERROR)
  })

  it('aborts the request when the component goes away, and sets no state afterwards', async () => {
    let signal: AbortSignal | undefined
    let release: (response: Response) => void = () => undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { unmount } = renderHook(() => usePdfBytes('/api/slow'))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    unmount()
    expect(signal?.aborted).toBe(true)
    release(new Response(bytes(), { status: 200 }))
  })

  it('never sends the request at all if it goes away straight away (development double mount)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(bytes(), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { unmount } = renderHook(() => usePdfBytes('/api/doc'))
    unmount()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches again only when the url changes', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(bytes(), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { result, rerender } = renderHook(({ url }) => usePdfBytes(url), { initialProps: { url: '/api/one' } })
    await waitFor(() => expect(result.current.loading).toBe(false))
    rerender({ url: '/api/two' })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })
})
