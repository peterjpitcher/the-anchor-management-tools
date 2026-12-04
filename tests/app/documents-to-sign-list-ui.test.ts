import { describe, expect, it } from 'vitest'
import { formatUploadRowSubtitle, UPLOAD_LIST_FILTERS } from '@/app/(authenticated)/documents-to-sign/_shared/list-ui'
import type { UploadListRow } from '@/lib/signing/uploads/types'

function row(overrides: Partial<UploadListRow> = {}): UploadListRow {
  return {
    draftId: 'd',
    seriesId: 's',
    title: 'T',
    brand: 'staff',
    version: 1,
    documentId: null,
    status: 'draft',
    signerNames: [],
    signedCount: 0,
    signerCount: 0,
    updatedAt: '2026-12-03T10:00:00.000Z',
    expiresAt: null,
    vendorName: null,
    ...overrides,
  }
}

describe('list-ui', () => {
  it('maps every tab to a filter', () => {
    expect(UPLOAD_LIST_FILTERS.map((tab) => tab.filter)).toEqual(['drafts', 'out', 'completed', 'closed'])
  })

  it('describes a draft', () => {
    expect(formatUploadRowSubtitle(row())).toBe('Last changed 3 Dec 2026')
  })

  it('adds the client, the version and the expiry for a document out for signing', () => {
    expect(
      formatUploadRowSubtitle(row({ status: 'waiting', vendorName: 'Acme Ltd', version: 2, expiresAt: '2026-12-31T10:00:00.000Z' }))
    ).toBe('For Acme Ltd. Version 2. Updated 3 Dec 2026. Link works until 31 Dec 2026')
  })

  it('reads the London date at a day boundary, in any zone', () => {
    // 23:30 UTC on 30 June is already 1 July in London.
    expect(formatUploadRowSubtitle(row({ updatedAt: '2026-06-30T23:30:00.000Z' }))).toBe('Last changed 1 Jul 2026')
  })

  it('leaves the expiry off a finished document', () => {
    expect(formatUploadRowSubtitle(row({ status: 'completed', expiresAt: '2026-12-31T10:00:00.000Z' }))).toBe('Updated 3 Dec 2026')
  })
})
