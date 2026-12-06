// The Documents to Sign pages (Release 1, stream B): the list and its tabs, the access check,
// the draft page (wizard or summary) and the series redirect.
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UploadDraft, UploadListRow } from '@/lib/signing/uploads/types'

const mocks = vi.hoisted(() => ({
  assertAdmin: vi.fn(),
  listUploadDrafts: vi.fn(),
  getUploadDraft: vi.fn(),
  getNewestUploadDraftInSeries: vi.fn(),
  getMySavedSignature: vi.fn(),
  getUploadedDocumentRecord: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND')
  }),
}))

vi.mock('next/navigation', () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT ${path}`)
  }),
  notFound: mocks.notFound,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/documents-to-sign',
}))
vi.mock('@/lib/signing/uploads/access', () => ({
  assertSigningUploadsAdminForPage: mocks.assertAdmin,
}))
vi.mock('@/app/actions/signing-uploads', () => ({
  listUploadDrafts: mocks.listUploadDrafts,
  getUploadDraft: mocks.getUploadDraft,
  getNewestUploadDraftInSeries: mocks.getNewestUploadDraftInSeries,
  createUploadDraft: vi.fn(),
  deleteUploadDraft: vi.fn(),
}))
vi.mock('@/app/actions/signing-upload-signature', () => ({
  getMySavedSignature: mocks.getMySavedSignature,
  saveMySignatureImage: vi.fn(),
  removeMySignatureImage: vi.fn(),
}))
vi.mock('@/app/actions/signing-upload-manage', () => ({
  getUploadedDocumentRecord: mocks.getUploadedDocumentRecord,
}))
vi.mock('@/components/features/signing/uploaded/UploadedDocumentRecord', () => ({
  UploadedDocumentRecord: (props: { record: { document: { id: string } } }) => (
    <div data-testid="record">record for {props.record.document.id}</div>
  ),
}))
vi.mock('@/components/features/signing/uploaded/wizard/UploadWizard', () => ({
  UploadWizard: (props: { draft: UploadDraft; ownerHasSavedSignature: boolean }) => (
    <div data-testid="wizard">
      wizard for {props.draft.title}, saved signature {String(props.ownerHasSavedSignature)}
    </div>
  ),
}))

import DocumentsToSignPage from '@/app/(authenticated)/documents-to-sign/page'
import UploadedDocumentPage from '@/app/(authenticated)/documents-to-sign/[id]/page'
import UploadSeriesPage from '@/app/(authenticated)/documents-to-sign/series/[seriesId]/page'

function row(overrides: Partial<UploadListRow> = {}): UploadListRow {
  return {
    draftId: 'draft-1',
    seriesId: 'series-1',
    title: 'Supply agreement',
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

function draft(overrides: Partial<UploadDraft> = {}): UploadDraft {
  return {
    id: 'draft-1',
    seriesId: 'series-1',
    title: 'Supply agreement',
    brand: 'staff',
    message: null,
    vendorId: null,
    originalPdfPath: null,
    originalSha256: null,
    pageCount: 3,
    pages: [],
    recipients: [{ key: 'r1', name: 'Sam Example', email: 'sam@example.com', role: 'supplier', signingForCompany: false, companyName: null, order: 1 }],
    fields: [],
    ownerSignedAt: null,
    ownerSignature: null,
    sentDocumentId: null,
    createdBy: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
    ...overrides,
  }
}

const params = (id: string): { params: Promise<{ id: string }> } => ({ params: Promise.resolve({ id }) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.assertAdmin.mockResolvedValue({ userId: 'user-1', email: null })
  mocks.listUploadDrafts.mockResolvedValue({ success: true, data: { rows: [], truncated: false } })
  mocks.getMySavedSignature.mockResolvedValue({ success: true, data: { hasSignature: true, updatedAt: null, previewUrl: null } })
})

describe('Documents to Sign list', () => {
  it.each([
    [undefined, 'drafts', 'There are no drafts. Start one with New Document.'],
    ['drafts', 'drafts', 'There are no drafts. Start one with New Document.'],
    ['out', 'out', 'Nothing is out for signing.'],
    ['completed', 'completed', 'Nothing has been completed yet.'],
    ['closed', 'closed', 'Nothing has been declined or withdrawn.'],
  ])('show=%s loads the %s filter and says so when it is empty', async (show, filter, empty) => {
    render(await DocumentsToSignPage({ searchParams: Promise.resolve({ show }) }))

    expect(mocks.listUploadDrafts).toHaveBeenCalledWith(filter)
    expect(screen.getByText(empty)).toBeTruthy()
    expect(screen.getAllByRole('link', { name: 'New Document' })[0].getAttribute('href')).toBe('/documents-to-sign/new')
    expect(screen.getAllByRole('link', { name: 'Settings' })[0].getAttribute('href')).toBe('/documents-to-sign/settings')
  })

  it('shows the rows of a tab', async () => {
    mocks.listUploadDrafts.mockResolvedValue({ success: true, data: { rows: [row()], truncated: false } })

    render(await DocumentsToSignPage({ searchParams: Promise.resolve({}) }))

    expect(screen.getByText('Supply agreement')).toBeTruthy()
    expect(screen.queryByText('There are no drafts. Start one with New Document.')).toBeNull()
  })

  it('shows a danger alert and not an empty list when the load fails', async () => {
    mocks.listUploadDrafts.mockResolvedValue({ error: 'The database did not answer' })

    render(await DocumentsToSignPage({ searchParams: Promise.resolve({}) }))

    expect(screen.getByText('The documents could not be loaded')).toBeTruthy()
    expect(screen.getByText('The database did not answer')).toBeTruthy()
    expect(screen.queryByText('There are no drafts. Start one with New Document.')).toBeNull()
  })

  it('says when the list is cut at 100', async () => {
    mocks.listUploadDrafts.mockResolvedValue({ success: true, data: { rows: [row()], truncated: true } })

    render(await DocumentsToSignPage({ searchParams: Promise.resolve({}) }))

    expect(screen.getByText(/Showing the most recent 100/)).toBeTruthy()
  })

  it('redirects a non-super-admin to /unauthorized and loads nothing', async () => {
    mocks.assertAdmin.mockImplementation(async () => {
      throw new Error('NEXT_REDIRECT /unauthorized')
    })

    await expect(DocumentsToSignPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_REDIRECT /unauthorized')
    expect(mocks.listUploadDrafts).not.toHaveBeenCalled()
  })
})

describe('Draft page', () => {
  it('renders the wizard for an unsent draft', async () => {
    mocks.getUploadDraft.mockResolvedValue({ success: true, data: draft() })

    render(await UploadedDocumentPage(params('draft-1')))

    expect(screen.getByTestId('wizard').textContent).toContain('wizard for Supply agreement, saved signature true')
  })

  it('renders the record view for a sent draft, with no wizard', async () => {
    mocks.getUploadDraft.mockResolvedValue({ success: true, data: draft({ sentDocumentId: 'doc-9' }) })
    mocks.getUploadedDocumentRecord.mockResolvedValue({ success: true, data: { document: { id: 'doc-9' } } })

    render(await UploadedDocumentPage(params('draft-1')))

    expect(screen.queryByTestId('wizard')).toBeNull()
    expect(screen.getByTestId('record').textContent).toContain('record for doc-9')
    expect(mocks.getUploadedDocumentRecord).toHaveBeenCalledWith('draft-1')
  })

  it('shows an alert when the record of a sent draft cannot be loaded', async () => {
    mocks.getUploadDraft.mockResolvedValue({ success: true, data: draft({ sentDocumentId: 'doc-9' }) })
    mocks.getUploadedDocumentRecord.mockResolvedValue({ success: false, error: 'The record did not load' })

    render(await UploadedDocumentPage(params('draft-1')))

    expect(screen.getByText('The record could not be loaded')).toBeTruthy()
    expect(screen.queryByTestId('record')).toBeNull()
  })

  it('shows an alert when the draft cannot be loaded', async () => {
    mocks.getUploadDraft.mockResolvedValue({ error: 'The database did not answer' })

    render(await UploadedDocumentPage(params('draft-1')))

    expect(screen.getByText('The document could not be loaded')).toBeTruthy()
  })

  it('is a 404 for a draft that does not exist', async () => {
    mocks.getUploadDraft.mockResolvedValue({ success: false, error: 'That draft could not be found.', code: 'not_found' })

    await expect(UploadedDocumentPage(params('nope'))).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('redirects a non-super-admin before reading the draft', async () => {
    mocks.assertAdmin.mockImplementation(async () => {
      throw new Error('NEXT_REDIRECT /unauthorized')
    })

    await expect(UploadedDocumentPage(params('draft-1'))).rejects.toThrow('NEXT_REDIRECT /unauthorized')
    expect(mocks.getUploadDraft).not.toHaveBeenCalled()
  })
})

describe('Series page', () => {
  const series = (seriesId: string): { params: Promise<{ seriesId: string }> } => ({ params: Promise.resolve({ seriesId }) })

  it('redirects to the newest version the server names', async () => {
    mocks.getNewestUploadDraftInSeries.mockResolvedValue({ success: true, data: { draftId: 'v2' } })

    await expect(UploadSeriesPage(series('series-1'))).rejects.toThrow('NEXT_REDIRECT /documents-to-sign/v2')
    expect(mocks.getNewestUploadDraftInSeries).toHaveBeenCalledWith('series-1')
  })

  it('is a 404 for a series the server says is not there', async () => {
    mocks.getNewestUploadDraftInSeries.mockResolvedValue({ success: false, error: 'That draft could not be found.', code: 'not_found' })

    await expect(UploadSeriesPage(series('missing'))).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('shows an alert, not a 404, when the read failed', async () => {
    mocks.getNewestUploadDraftInSeries.mockResolvedValue({ success: false, error: 'The database did not answer' })

    render(await UploadSeriesPage(series('series-1')))

    expect(screen.getByText('The document could not be loaded')).toBeTruthy()
  })

  it('is not a 404 whatever the wording of a read failure says', async () => {
    mocks.getNewestUploadDraftInSeries.mockResolvedValue({ success: false, error: 'Series not found in cache' })

    render(await UploadSeriesPage(series('series-1')))

    expect(screen.getByText('The document could not be loaded')).toBeTruthy()
  })
})
