import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * A slip batch (vouchers made on demand and printed on the receipt printer) has no A4 card: the render
 * and download routes refuse it, as they refuse an email batch, and a normal batch is not affected.
 */

const { batchRow } = vi.hoisted(() => ({ batchRow: { current: null as Record<string, unknown> | null } }))

vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/pdf-generator', () => ({ generatePDFFromHTML: vi.fn() }))
vi.mock('@/lib/voucher-card-template', () => ({ buildVoucherBatchHtml: vi.fn() }))
vi.mock('@/lib/vouchers/qr', () => ({ cardQrDataUri: vi.fn() }))
vi.mock('@/lib/api/permissions', () => ({
  requireModulePermission: vi.fn(async () => {
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = () => chain
    chain.neq = () => chain
    chain.maybeSingle = async () => ({ data: batchRow.current, error: null })
    chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], count: 0, error: null })
    return { ok: true, supabase: { from: () => chain, storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: { message: 'x' } }) }) } } }
  }),
}))

import { POST as render } from '@/app/api/vouchers/batches/[id]/render/route'
import { GET as download } from '@/app/api/vouchers/batches/[id]/download/route'

const params = { params: Promise.resolve({ id: 'b-1' }) }

beforeEach(() => {
  batchRow.current = null
})

describe('the A4 batch routes and a slip batch', () => {
  it('refuses to render a slip batch', async () => {
    batchRow.current = { id: 'b-1', digital: false, slip: true, pdf_status: 'ready' }
    const response = await render(
      new NextRequest('http://localhost/api/vouchers/batches/b-1/render', { method: 'POST', body: '{}' }),
      params
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'SLIP_BATCH' })
  })

  it('refuses to download a slip batch', async () => {
    batchRow.current = { id: 'b-1', digital: false, slip: true, pdf_status: 'ready', pdf_path: null }
    const response = await download(new NextRequest('http://localhost/api/vouchers/batches/b-1/download'), params)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'SLIP_BATCH' })
  })

  it('still refuses an email batch as before', async () => {
    batchRow.current = { id: 'b-1', digital: true, slip: false, pdf_status: 'ready', pdf_path: null }
    const response = await download(new NextRequest('http://localhost/api/vouchers/batches/b-1/download'), params)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'DIGITAL_BATCH' })
  })

  it('does not call a normal batch a slip batch', async () => {
    batchRow.current = { id: 'b-1', digital: false, slip: false, pdf_status: 'pending', pdf_path: null }
    const response = await download(new NextRequest('http://localhost/api/vouchers/batches/b-1/download'), params)
    // Not ready and no file: the old refusal, not the slip one.
    expect(response.status).toBe(409)
    expect(await response.json()).not.toMatchObject({ code: 'SLIP_BATCH' })
  })
})
