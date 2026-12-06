// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  canView: vi.fn(),
  getDocument: vi.fn(),
  download: vi.fn(),
}))

vi.mock('@/lib/signing/staff', () => ({
  getSigningStaffUser: mocks.getUser,
  canViewSigningKind: mocks.canView,
}))
vi.mock('@/lib/signing/service', () => {
  class SigningError extends Error {
    constructor(public readonly code: string, message: string) {
      super(message)
    }
  }
  return { SigningError, getSigningDocument: mocks.getDocument, downloadSigningPdf: mocks.download }
})
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import { GET } from '@/app/api/signing/documents/[id]/pdf/route'

const ID = '11111111-1111-4111-8111-111111111111'
const call = (id = ID): Promise<Response> =>
  GET(new NextRequest(`http://localhost/api/signing/documents/${id}/pdf`), { params: Promise.resolve({ id }) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getUser.mockResolvedValue({ id: 'user-1' })
  mocks.canView.mockResolvedValue(true)
  mocks.getDocument.mockResolvedValue({ id: ID, kind: 'uploaded_document' })
})

describe('GET /api/signing/documents/[id]/pdf', () => {
  it('streams the PDF as a download, uncached, whatever its size', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 3, 9)
    mocks.download.mockResolvedValue({ buffer: big, fileName: 'Retainer-signed.pdf' })

    const response = await call()

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="Retainer-signed.pdf"')
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(response.headers.get('content-length')).toBeNull()
    expect(Buffer.from(await response.arrayBuffer()).equals(big)).toBe(true)
  })

  it('refuses with no session, without permission and for a bad or unknown id', async () => {
    mocks.getUser.mockResolvedValueOnce(null)
    expect((await call()).status).toBe(401)

    mocks.canView.mockResolvedValueOnce(false)
    expect((await call()).status).toBe(403)

    expect((await call('nope')).status).toBe(404)

    mocks.getDocument.mockResolvedValueOnce(null)
    expect((await call()).status).toBe(404)
    expect(mocks.download).not.toHaveBeenCalled()
  })
})
