import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UploadListRow } from '@/lib/signing/uploads/types'

const mocks = vi.hoisted(() => ({
  deleteUploadDraft: vi.fn(),
  refresh: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: mocks.refresh }),
}))
vi.mock('@/app/actions/signing-uploads', () => ({ deleteUploadDraft: mocks.deleteUploadDraft }))

import { toast } from '@/ds'
import { UploadList } from '@/components/features/signing/uploaded/UploadList'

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

let success: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  success = vi.spyOn(toast, 'success').mockReturnValue('toast-id')
})

describe('UploadList', () => {
  it('labels each status with its own badge', () => {
    render(
      <UploadList
        rows={[
          row({ draftId: 'a', title: 'A', status: 'draft' }),
          row({ draftId: 'b', title: 'B', status: 'waiting', signerNames: ['Sam'], signerCount: 1 }),
          row({ draftId: 'c', title: 'C', status: 'part_signed', signerNames: ['Sam', 'Lee'], signerCount: 2, signedCount: 1 }),
          row({ draftId: 'd', title: 'D', status: 'completed' }),
          row({ draftId: 'e', title: 'E', status: 'declined' }),
        ]}
      />
    )

    expect(screen.getByText('Draft').className).toContain('bg-')
    expect(screen.getByText('Waiting to be signed')).toBeTruthy()
    expect(screen.getByText('Partly signed')).toBeTruthy()
    expect(screen.getByText('Completed')).toBeTruthy()
    expect(screen.getByText('Declined')).toBeTruthy()
    expect(screen.getByText(/Sam, Lee\. 1 of 2 signed/)).toBeTruthy()
  })

  it('uses a different tone for completed and declined badges', () => {
    render(
      <UploadList
        rows={[row({ draftId: 'd', status: 'completed', title: 'D' }), row({ draftId: 'e', status: 'declined', title: 'E' })]}
      />
    )

    expect(screen.getByText('Completed').className).not.toBe(screen.getByText('Declined').className)
  })

  it('offers Delete on drafts only', () => {
    render(<UploadList rows={[row({ draftId: 'a', title: 'A' }), row({ draftId: 'b', title: 'B', status: 'waiting' })]} />)

    expect(screen.getAllByRole('button', { name: /Delete/ })).toHaveLength(1)
    expect(screen.getAllByRole('link', { name: /Open/ })).toHaveLength(2)
  })

  it('deletes a draft after the confirm, and says so', async () => {
    mocks.deleteUploadDraft.mockResolvedValue({ success: true })
    const user = userEvent.setup()
    render(<UploadList rows={[row()]} />)

    await user.click(screen.getByRole('button', { name: /Delete/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Delete Draft')).toBeTruthy()
    expect(mocks.deleteUploadDraft).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(mocks.deleteUploadDraft).toHaveBeenCalledWith({ draftId: 'draft-1' }))
    await waitFor(() => expect(screen.queryByText('Supply agreement')).toBeNull())
    expect(success).toHaveBeenCalledWith('Draft deleted')
    expect(mocks.refresh).toHaveBeenCalled()
  })

  it('keeps the draft and shows the error when the delete fails', async () => {
    mocks.deleteUploadDraft.mockResolvedValue({ error: 'The draft could not be deleted' })
    const user = userEvent.setup()
    render(<UploadList rows={[row()]} />)

    await user.click(screen.getByRole('button', { name: /Delete/ }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    expect(await within(dialog).findByText('The draft could not be deleted')).toBeTruthy()
    expect(screen.getByText('Supply agreement')).toBeTruthy()
    expect(success).not.toHaveBeenCalled()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('does not delete when the dialog is cancelled', async () => {
    const user = userEvent.setup()
    render(<UploadList rows={[row()]} />)

    await user.click(screen.getByRole('button', { name: /Delete/ }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(mocks.deleteUploadDraft).not.toHaveBeenCalled()
    expect(screen.getByText('Supply agreement')).toBeTruthy()
  })
})
