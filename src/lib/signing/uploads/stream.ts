/**
 * Streams PDF bytes. Vercel caps an ordinary response body at 4.5 MB but not a streamed one
 * (plan A.1 d), so every route that returns a PDF which can pass 4.5 MB goes through this. 64 KB
 * chunks, no Content-Length. Never cached: the bytes are private signing material.
 */
const CHUNK_BYTES = 64 * 1024

export interface PdfStreamInit {
  fileName?: string
  disposition?: 'inline' | 'attachment'
}

/** A header-safe file name: no quotes, slashes, control characters or non-ASCII. */
function safeFileName(name: string): string {
  const cleaned = name
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/["\\/;]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150)
  return cleaned.length > 0 ? cleaned : 'document'
}

export function pdfStreamResponse(bytes: Buffer, init: PdfStreamInit = {}): Response {
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const end = Math.min(offset + CHUNK_BYTES, bytes.length)
      // A copy, so a consumer that keeps a chunk cannot see or change the shared buffer.
      controller.enqueue(new Uint8Array(bytes.subarray(offset, end)))
      offset = end
    },
  })

  const headers = new Headers({
    'Content-Type': 'application/pdf',
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  })
  const disposition = init.disposition ?? 'inline'
  headers.set(
    'Content-Disposition',
    init.fileName ? `${disposition}; filename="${safeFileName(init.fileName)}"` : disposition
  )
  return new Response(body, { status: 200, headers })
}
