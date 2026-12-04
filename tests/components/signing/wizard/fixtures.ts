import type { DraftField, DraftRecipient, PageGeometry, UploadDraft } from '@/lib/signing/uploads/types'

export const PAGES: PageGeometry[] = [
  { page: 1, cropBox: { x: 0, y: 0, width: 595, height: 842 }, rotation: 0, width: 595, height: 842 },
  { page: 2, cropBox: { x: 0, y: 0, width: 595, height: 842 }, rotation: 0, width: 595, height: 842 },
]

export function recipient(key: string, over: Partial<DraftRecipient> = {}): DraftRecipient {
  return {
    key,
    name: `Person ${key}`,
    email: `${key}@example.com`,
    role: 'client',
    signingForCompany: false,
    companyName: null,
    order: 1,
    ...over,
  }
}

export function field(id: string, over: Partial<DraftField> = {}): DraftField {
  return {
    id,
    recipientKey: 'a',
    type: 'signature',
    label: null,
    required: true,
    page: 1,
    x: 0.1,
    y: 0.1,
    width: 0.25,
    height: 0.06,
    value: null,
    ...over,
  }
}

export function draft(over: Partial<UploadDraft> = {}): UploadDraft {
  return {
    id: 'draft-1',
    seriesId: 'draft-1',
    title: 'Services agreement',
    brand: 'staff',
    message: null,
    vendorId: null,
    originalPdfPath: 'signing_upload/draft-1/u1/original.pdf',
    originalSha256: 'abc',
    pageCount: 2,
    pages: PAGES,
    recipients: [],
    fields: [],
    ownerSignedAt: null,
    ownerSignature: null,
    sentDocumentId: null,
    createdBy: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    ...over,
  }
}
