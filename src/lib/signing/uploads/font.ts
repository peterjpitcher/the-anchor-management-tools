import { promises as fs } from 'fs'
import path from 'path'
import { SIGNATURE_FONT_EXPECTED_BYTES, SIGNATURE_FONT_PATH } from './limits'

/**
 * The handwriting font for typed signatures (Allura Regular, SIL Open Font Licence 1.1). Server
 * only. The same file is the on-screen `@font-face` named `Signing Script` (src/app/globals.css)
 * and the file pdf-lib embeds, so a typed signature looks the same on screen and on the finished
 * document.
 *
 * It is read from the deployment bundle with `fs`, like the document logos, so
 * next.config.mjs names it in outputFileTracingIncludes for every route
 * (tests/guards/signing-font-tracing.test.ts keeps that entry in place).
 *
 * Unlike a logo, a missing or damaged font is an error, not a quiet omission: a typed signature
 * that cannot be drawn must stop the stamp, never produce a document that looks signed and is not.
 */

let cached: Promise<Uint8Array> | null = null

async function loadSignatureFont(): Promise<Uint8Array> {
  const file = path.join(process.cwd(), SIGNATURE_FONT_PATH)
  let bytes: Buffer
  try {
    bytes = await fs.readFile(file)
  } catch (error) {
    throw new Error(
      `The signature font could not be read from ${SIGNATURE_FONT_PATH}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  // A TrueType file starts 00 01 00 00; the length is the upstream file's.
  const isTrueType = bytes.length >= 4 && bytes.readUInt32BE(0) === 0x00010000
  if (!isTrueType || bytes.length !== SIGNATURE_FONT_EXPECTED_BYTES) {
    throw new Error(`The signature font at ${SIGNATURE_FONT_PATH} is not the expected file (${bytes.length} bytes).`)
  }
  return new Uint8Array(bytes)
}

/** The font bytes, read once per server instance. A failed read is not cached, so the next call retries. */
export function readSignatureFont(): Promise<Uint8Array> {
  if (!cached) {
    cached = loadSignatureFont().catch((error: unknown) => {
      cached = null
      throw error
    })
  }
  // A copy, so no caller can change the cached bytes.
  return cached.then((bytes) => new Uint8Array(bytes))
}
