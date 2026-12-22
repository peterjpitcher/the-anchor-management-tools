import { describe, expect, it } from 'vitest'
import archiver from 'archiver'
import { PassThrough } from 'node:stream'
import { zipListsEntry } from '@/lib/receipts/zip-entries'

async function buildZip(entries: Record<string, string>): Promise<Blob> {
  const archive = archiver('zip', { zlib: { level: 9 } })
  const out = new PassThrough()
  const chunks: Buffer[] = []
  out.on('data', (chunk: Buffer) => chunks.push(chunk))
  const done = new Promise<void>((resolve) => out.on('end', () => resolve()))
  archive.pipe(out)
  for (const [name, content] of Object.entries(entries)) archive.append(content, { name })
  await archive.finalize()
  await done
  return new Blob([Buffer.concat(chunks)])
}

describe('zipListsEntry', () => {
  it('finds an entry named in the central directory', async () => {
    const zip = await buildZip({ 'a.pdf': 'x'.repeat(5000), 'MISSING_FILES.txt': 'missing' })
    expect(await zipListsEntry(zip, 'MISSING_FILES.txt')).toBe(true)
  })

  it('is false when the entry is absent', async () => {
    const zip = await buildZip({ 'a.pdf': 'x'.repeat(5000), 'MANIFEST.csv': 'id' })
    expect(await zipListsEntry(zip, 'MISSING_FILES.txt')).toBe(false)
  })
})
