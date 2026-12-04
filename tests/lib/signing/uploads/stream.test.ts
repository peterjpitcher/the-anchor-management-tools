// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { pdfStreamResponse } from '@/lib/signing/uploads/stream'

describe('pdfStreamResponse', () => {
  it('streams the exact bytes in chunks with no Content-Length', async () => {
    const bytes = Buffer.alloc(200_000)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251
    const response = pdfStreamResponse(bytes, { fileName: 'Retainer "v2".pdf' })
    expect(response.body).toBeInstanceOf(ReadableStream)
    expect(response.headers.get('content-length')).toBeNull()
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('content-disposition')).toBe('inline; filename="Retainer v2.pdf"')

    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    expect(chunks.length).toBeGreaterThan(1)
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(64 * 1024)
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true)
  })

  it('streams an empty body and honours attachment', async () => {
    const response = pdfStreamResponse(Buffer.alloc(0), { disposition: 'attachment' })
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect((await response.arrayBuffer()).byteLength).toBe(0)
  })
})
