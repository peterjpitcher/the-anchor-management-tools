import { describe, expect, it } from 'vitest'
import { buildUploadedContext, readUploadedContext } from '@/lib/signing/uploads/context'

const FULL = {
  draft_id: 'd',
  message: 'Hello',
  sender_name: 'Peter Pitcher',
  original_sha256: 'a'.repeat(64),
  uploaded_sha256: 'b'.repeat(64),
  page_count: 3,
  owner_party_id: 'p',
}

describe('the uploaded document context', () => {
  it('reads back exactly what Send stored', () => {
    expect(readUploadedContext(buildUploadedContext(FULL))).toEqual(FULL)
  })

  it('reads a missing message or sender as null', () => {
    const read = readUploadedContext(buildUploadedContext({ ...FULL, message: null, sender_name: null }))
    expect(read).toMatchObject({ message: null, sender_name: null })
  })

  it('is null when absent or damaged, so a reader never trusts half a record', () => {
    expect(readUploadedContext(undefined)).toBeNull()
    expect(readUploadedContext({})).toBeNull()
    expect(readUploadedContext({ upload: 'x' })).toBeNull()
    expect(readUploadedContext({ upload: { ...FULL, original_sha256: '' } })).toBeNull()
    expect(readUploadedContext({ upload: { ...FULL, owner_party_id: undefined } })).toBeNull()
  })
})
