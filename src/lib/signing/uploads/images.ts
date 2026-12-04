import sharp from 'sharp'
import { createHash } from 'node:crypto'
import { MAX_SIGNATURE_IMAGE_BYTES, SIGNATURE_IMAGE_MAX_HEIGHT, SIGNATURE_IMAGE_MAX_WIDTH } from './limits'

/**
 * Signature images are never stored as received. This re-encodes every one to a bounded PNG with
 * all metadata dropped (plan A.8). A file is judged by its bytes, never by its name or the type
 * the browser reported. Server only. Shared with Release 2 (drawn signatures arrive as PNG data
 * URLs and go through the same function).
 */

export type SignatureImageErrorCode = 'image_invalid' | 'image_too_large'

export class SignatureImageError extends Error {
  readonly code: SignatureImageErrorCode
  constructor(code: SignatureImageErrorCode, message: string) {
    super(message)
    this.name = 'SignatureImageError'
    this.code = code
  }
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function sniff(bytes: Uint8Array): 'png' | 'jpeg' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= PNG_MAGIC.length && PNG_MAGIC.every((byte, index) => bytes[index] === byte)) return 'png'
  return null
}

export async function normaliseSignatureImage(input: Buffer): Promise<{ png: Buffer; sha256: string }> {
  if (input.length === 0) throw new SignatureImageError('image_invalid', 'That file is empty.')
  if (input.length > MAX_SIGNATURE_IMAGE_BYTES) {
    throw new SignatureImageError('image_too_large', 'That image is too large. Use one under 2 MB.')
  }
  const kind = sniff(input)
  if (!kind) throw new SignatureImageError('image_invalid', 'That file is not a PNG or JPEG image.')

  try {
    const options = { failOn: 'error' as const, limitInputPixels: 40_000_000 }
    const metadata = await sharp(input, options).metadata()
    // A header that says one thing and a body that says another is not an image we trust.
    if ((metadata.format === 'jpeg' ? 'jpeg' : metadata.format) !== kind) {
      throw new SignatureImageError('image_invalid', 'That file is not a PNG or JPEG image.')
    }
    const png = await sharp(input, options)
      .rotate()
      .resize({
        width: SIGNATURE_IMAGE_MAX_WIDTH,
        height: SIGNATURE_IMAGE_MAX_HEIGHT,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer()
    return { png, sha256: createHash('sha256').update(png).digest('hex') }
  } catch (error) {
    if (error instanceof SignatureImageError) throw error
    // The decoder's own message can name internals; the owner is told the file could not be read.
    throw new SignatureImageError('image_invalid', 'That image could not be read. Try a different file.')
  }
}
