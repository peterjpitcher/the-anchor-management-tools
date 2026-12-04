// @vitest-environment node
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readSignatureFont } from '@/lib/signing/uploads/font'
import { SIGNATURE_FONT_EXPECTED_BYTES } from '@/lib/signing/uploads/limits'

/** SHA-256 of Allura-Regular.ttf as downloaded from the Google Fonts repository on 4 December 2026. */
const ALLURA_SHA256 = '9c142b2e515832c0dfc4ff8b8ea18f40314943bf937b72e2b23c4661bac14cc6'

describe('readSignatureFont', () => {
  it('reads the committed Allura file, a TrueType font of the expected size and content', async () => {
    const bytes = await readSignatureFont()

    expect(bytes.length).toBe(SIGNATURE_FONT_EXPECTED_BYTES)
    expect(Array.from(bytes.slice(0, 4))).toEqual([0, 1, 0, 0])
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(ALLURA_SHA256)
  })

  it('hands every caller its own copy, so one cannot change the cached bytes', async () => {
    const first = await readSignatureFont()
    first[0] = 255
    const second = await readSignatureFont()

    expect(second[0]).toBe(0)
  })
})
