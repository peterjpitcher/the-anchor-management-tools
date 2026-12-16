// The Receipts header: Upload statements opens a drawer, Accountant pack a dialog, and the
// clean-up action sits in a More menu.
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ReceiptsHeaderActions } from '@/app/(authenticated)/receipts/_components/ui/ReceiptsHeaderActions'

const mocks = vi.hoisted(() => ({ canManage: true }))

vi.mock('@/contexts/PermissionContext', () => ({
  usePermissions: () => ({ hasPermission: () => mocks.canManage }),
}))
vi.mock('@/app/(authenticated)/receipts/_components/ui/ReceiptUpload', () => ({
  ReceiptUpload: () => <div>Upload form</div>,
}))
vi.mock('@/app/(authenticated)/receipts/_components/ui/AccountantPackDialog', () => ({
  AccountantPackDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Accountant pack">Pack dialog</div> : null,
}))
vi.mock('@/app/(authenticated)/receipts/_components/ui/ReceiptReclassify', () => ({
  ReceiptMoreMenu: () => <button type="button">More</button>,
}))

const SLOW = { timeout: 10_000 }

describe('ReceiptsHeaderActions', () => {
  it('opens the statement upload in a drawer titled "Statement upload"', async () => {
    render(<ReceiptsHeaderActions canExport lastImport={null} />)

    expect(screen.queryByText('Upload form')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Upload statements' }))

    expect(await screen.findByRole('dialog', { name: 'Statement upload' }, SLOW)).toBeTruthy()
    expect(screen.getByText('Upload form')).toBeTruthy()
  })

  it('opens the accountant pack in a dialog for someone who may export', async () => {
    render(<ReceiptsHeaderActions canExport lastImport={null} />)

    fireEvent.click(screen.getByRole('button', { name: 'Accountant pack' }))

    expect(await screen.findByRole('dialog', { name: 'Accountant pack' }, SLOW)).toBeTruthy()
    expect(screen.getByText('Pack dialog')).toBeTruthy()
  })

  it('does not show Accountant pack to someone who may not export', () => {
    render(<ReceiptsHeaderActions canExport={false} lastImport={null} />)

    expect(screen.queryByRole('button', { name: 'Accountant pack' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Upload statements' })).toBeTruthy()
  })

  it('shows the More menu only to someone who may manage receipts', () => {
    const { unmount } = render(<ReceiptsHeaderActions canExport lastImport={null} />)
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy()
    unmount()

    mocks.canManage = false
    render(<ReceiptsHeaderActions canExport lastImport={null} />)
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
    mocks.canManage = true
  })
})
