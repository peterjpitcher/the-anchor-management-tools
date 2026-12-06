// @vitest-environment node
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { SignatureImageError, normaliseSignatureImage } from '@/lib/signing/uploads/images'

async function expectRefused(input: Buffer, code: string): Promise<void> {
  await expect(normaliseSignatureImage(input)).rejects.toMatchObject({ name: 'SignatureImageError', code })
}

describe('normaliseSignatureImage', () => {
  it('re-encodes a PNG to a bounded PNG with a fingerprint', async () => {
    const png = await sharp({ create: { width: 2400, height: 800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer()
    const result = await normaliseSignatureImage(png)
    const meta = await sharp(result.png).metadata()
    expect(meta.format).toBe('png')
    expect(meta.width).toBeLessThanOrEqual(1200)
    expect(meta.height).toBeLessThanOrEqual(400)
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('accepts a JPEG, returns a PNG and drops metadata', async () => {
    const jpeg = await sharp({ create: { width: 300, height: 100, channels: 3, background: '#fff' } })
      .withMetadata({ exif: { IFD0: { Copyright: 'secret' } } })
      .jpeg()
      .toBuffer()
    const result = await normaliseSignatureImage(jpeg)
    const meta = await sharp(result.png).metadata()
    expect(meta.format).toBe('png')
    expect(meta.exif).toBeUndefined()
  })

  it('refuses a text file renamed .png, a GIF, an SVG and an empty file', async () => {
    await expectRefused(Buffer.from('not an image at all'), 'image_invalid')
    await expectRefused(Buffer.from('GIF89a\u0001\u0000\u0001\u0000'), 'image_invalid')
    await expectRefused(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image_invalid')
    await expectRefused(Buffer.alloc(0), 'image_invalid')
  })

  it('refuses a PNG header wrapped round rubbish', async () => {
    const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await expectRefused(Buffer.concat([header, Buffer.from('rubbish rubbish rubbish')]), 'image_invalid')
  })

  it('refuses an image over 2 MB', async () => {
    const noise = Buffer.alloc(1200 * 1000 * 3)
    for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 2654435761) >>> 24
    const big = await sharp(noise, { raw: { width: 1200, height: 1000, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
    expect(big.length).toBeGreaterThan(2 * 1024 * 1024)
    await expectRefused(big, 'image_too_large')
  })

  it('exports a typed error', () => {
    expect(new SignatureImageError('image_invalid', 'x').code).toBe('image_invalid')
  })
})
