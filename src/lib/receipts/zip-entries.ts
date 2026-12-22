/**
 * Whether a zip archive names an entry, read from its central directory at the end of the file.
 * Entry names are stored there as plain bytes, so a byte search of the tail is enough; the
 * archive is never unpacked. Used to spot MISSING_FILES.txt in a streamed receipts pack.
 */
const CENTRAL_DIRECTORY_TAIL_BYTES = 4 * 1024 * 1024

export async function zipListsEntry(zip: Blob, entryName: string): Promise<boolean> {
  const tail = zip.size > CENTRAL_DIRECTORY_TAIL_BYTES ? zip.slice(zip.size - CENTRAL_DIRECTORY_TAIL_BYTES) : zip
  const bytes = new Uint8Array(await readBlob(tail))
  const needle = new TextEncoder().encode(entryName)
  outer: for (let i = bytes.length - needle.length; i >= 0; i--) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) continue outer
    }
    return true
  }
  return false
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}
