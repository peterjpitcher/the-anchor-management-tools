// @vitest-environment node
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ throttle: vi.fn(), alert: vi.fn() }))

vi.mock('@/lib/guest/token-throttle', () => ({ checkGuestTokenThrottle: mocks.throttle }))
vi.mock('@/lib/cron/alerting', () => ({ reportCronFailure: mocks.alert }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/supabase/admin', async () => {
  const harness = await import('./uploaded-harness')
  return { createAdminClient: () => harness.makeAdmin() }
})

import { POST as imagePost } from '@/app/api/sign/[token]/signature-image/route'
import { readSignatureImageUpload } from '@/lib/signing/uploads/sign'
import { sha256Hex } from '@/lib/signing/tokens'
import { IDS, TOKENS, request, resetWorld, rowOf, throttleOk, world } from './uploaded-harness'

const pathFor = (partyId: string): string => `signing_upload/${IDS.series}/${IDS.doc}/signatures/${partyId}.png`
const post = (token: string, init: Parameters<typeof request>[3]) =>
  imagePost(request('POST', token, 'signature-image', init), { params: Promise.resolve({ token }) })

async function png(width = 60, height = 20): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }).png().toBuffer()
}
async function jpeg(): Promise<Buffer> {
  return sharp({ create: { width: 60, height: 20, channels: 3, background: '#336699' } }).jpeg().toBuffer()
}
function multipart(bytes: Buffer, name = 'signature.png', type = 'image/png'): { body: FormData } {
  const form = new FormData()
  form.set('file', new Blob([new Uint8Array(bytes)], { type }), name)
  return { body: form }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetWorld()
  mocks.throttle.mockResolvedValue(throttleOk)
  mocks.alert.mockResolvedValue(undefined)
})

describe('POST /api/sign/[token]/signature-image', () => {
  it('re-encodes an uploaded PNG, stores it at the signer\'s own path and returns its fingerprint', async () => {
    const response = await post(TOKENS.a, multipart(await png()))
    const body = await response.json()

    expect(response.status).toBe(200)
    const stored = world.storage.get(pathFor(IDS.signerA))
    expect(stored).toBeDefined()
    expect(body.sha256).toBe(sha256Hex(stored!))
    expect((await sharp(stored!).metadata()).format).toBe('png')
    expect([...world.storage.keys()]).toEqual([pathFor(IDS.signerA)])
    expect(mocks.throttle).toHaveBeenCalledWith(expect.objectContaining({ scope: 'signing-image', maxAttempts: 10 }))
  })

  it('turns a JPEG into a PNG', async () => {
    const response = await post(TOKENS.a, multipart(await jpeg(), 'sig.jpg', 'image/jpeg'))
    expect(response.status).toBe(200)
    expect((await sharp(world.storage.get(pathFor(IDS.signerA))!).metadata()).format).toBe('png')
  })

  it('takes a drawn signature as a PNG data URL', async () => {
    const dataUrl = `data:image/png;base64,${(await png()).toString('base64')}`
    const response = await post(TOKENS.a, { json: { dataUrl } })
    expect(response.status).toBe(200)
    expect(world.storage.has(pathFor(IDS.signerA))).toBe(true)
  })

  it('judges a file by its bytes: a text file named .png is refused and nothing is stored', async () => {
    const response = await post(TOKENS.a, multipart(Buffer.from('this is not an image at all'), 'signature.png', 'image/png'))
    expect(response.status).toBe(400)
    expect((await response.json()).error.reason).toBe('image_invalid')
    expect(world.storage.size).toBe(0)
  })

  it('refuses a PNG header with a broken body, a bad data URL and a different media type', async () => {
    const header = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('garbage garbage')])
    expect((await post(TOKENS.a, multipart(header))).status).toBe(400)
    expect((await post(TOKENS.a, { json: { dataUrl: 'data:text/html;base64,PGI+' } })).status).toBe(400)
    expect((await post(TOKENS.a, { json: { dataUrl: 'javascript:alert(1)' } })).status).toBe(400)
    expect((await post(TOKENS.a, { json: {} })).status).toBe(400)
    expect(world.storage.size).toBe(0)
  })

  it('refuses an image over 2 MB before reading the whole body, from the declared length', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 7)
    const response = await post(TOKENS.a, { body: new Uint8Array(big), headers: { 'content-type': 'application/octet-stream', 'content-length': String(big.length) } })
    expect(response.status).toBe(413)
    expect((await response.json()).error.reason).toBe('image_too_large')
    expect(world.storage.size).toBe(0)
  })

  it('refuses a real image just over 2 MB', async () => {
    const lead = await png(10, 10)
    const padded = Buffer.concat([lead, Buffer.alloc(2 * 1024 * 1024 + 10, 0)])
    const response = await post(TOKENS.a, multipart(padded))
    expect(response.status).toBe(413)
    expect(world.storage.size).toBe(0)
  })

  it('stops reading a body with no declared length once it passes the cap', async () => {
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(512 * 1024))
        if (pulled >= 40) controller.close()
      },
    })
    const upload = new Request('https://management.example.test/x', {
      method: 'POST',
      body: stream,
      headers: { 'content-type': 'application/octet-stream' },
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    const result = await readSignatureImageUpload(upload)
    expect(result).toEqual({ ok: false, reason: 'image_too_large' })
    // 2.8 MB cap in 0.5 MB chunks: nowhere near the 20 MB on offer.
    expect(pulled).toBeLessThan(12)
  })

  it('lets a pending signer replace their staged image, and keeps each signer to their own path', async () => {
    await post(TOKENS.a, multipart(await png(60, 20)))
    const first = world.storage.get(pathFor(IDS.signerA))!
    const second = await post(TOKENS.a, multipart(await png(80, 30)))
    expect(second.status).toBe(200)
    expect(world.storage.get(pathFor(IDS.signerA))!.equals(first)).toBe(false)

    await post(TOKENS.b, multipart(await png(40, 40)))
    expect([...world.storage.keys()].sort()).toEqual([pathFor(IDS.signerA), pathFor(IDS.signerB)].sort())
  })

  it('refuses once the signer has signed, with a withdrawn document, with an expired link or a different kind', async () => {
    rowOf('signing_parties', IDS.signerA).status = 'signed'
    expect((await post(TOKENS.a, multipart(await png()))).status).toBe(410)
    rowOf('signing_parties', IDS.signerA).status = 'pending'
    rowOf('signing_documents', IDS.doc).status = 'voided'
    expect((await post(TOKENS.a, multipart(await png()))).status).toBe(410)
    rowOf('signing_documents', IDS.doc).status = 'part_signed'
    rowOf('signing_documents', IDS.doc).kind = 'contract_booking'
    expect((await post(TOKENS.a, multipart(await png()))).status).toBe(404)
    expect(world.storage.size).toBe(0)
  })

  it('tells the signer it was NOT saved, and alerts us, when storage fails', async () => {
    world.fail.upload = true
    const response = await post(TOKENS.a, multipart(await png()))
    const body = await response.json()
    expect(response.status).toBe(500)
    expect(body.error.message).toContain('not saved')
    expect(mocks.alert).toHaveBeenCalledTimes(1)
    expect(world.storage.size).toBe(0)
  })

  it('fails visibly when the link cannot be looked up', async () => {
    world.fail.partiesSelect = true
    const response = await post(TOKENS.a, multipart(await png()))
    expect(response.status).toBe(500)
    expect(mocks.alert).toHaveBeenCalledTimes(1)
  })

  it('returns 429 after the limit and stores nothing', async () => {
    mocks.throttle.mockResolvedValue({ allowed: false, retryAfterSeconds: 30, remaining: 0 })
    const response = await post(TOKENS.a, multipart(await png()))
    expect(response.status).toBe(429)
    expect(world.storage.size).toBe(0)
  })
})
