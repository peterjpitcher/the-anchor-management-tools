import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  getReceiptPackPlan: vi.fn(),
  listReceiptPacks: vi.fn(),
  markReceiptPackSent: vi.fn(),
  setReceiptsLockDate: vi.fn(),
}))

vi.mock('@/app/actions/receipts', () => ({
  getReceiptPackPlan: mocks.getReceiptPackPlan,
  listReceiptPacks: mocks.listReceiptPacks,
  markReceiptPackSent: mocks.markReceiptPackSent,
}))
vi.mock('@/app/actions/receipt-rules', () => ({ setReceiptsLockDate: mocks.setReceiptsLockDate }))

import { AccountantPackDialog } from '@/app/(authenticated)/receipts/_components/ui/AccountantPackDialog'

const quarterOption = {
  year: 2026,
  quarter: 4,
  label: 'Q4 2026',
  startDate: '2026-10-01',
  endDate: '2026-12-31',
  isNext: true,
}

function zipResponse(headers: Record<string, string>) {
  return new Response(new Blob(['zip']), {
    status: 200,
    headers: { 'Content-Disposition': 'attachment; filename="receipts_q4_2026.zip"', ...headers },
  })
}

function renderDialog(isSuperAdmin = true) {
  return render(<AccountantPackDialog open onClose={() => {}} canExport isSuperAdmin={isSuperAdmin} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getReceiptPackPlan.mockResolvedValue({
    success: true,
    data: {
      quarter: quarterOption,
      paymentCount: 412,
      late: {
        payments: 5,
        receiptsAdded: 3,
        receiptsRemoved: 1,
        statusChanged: 0,
        categoryChanged: 1,
        reasonChanged: 0,
        newPayments: 0,
        removedPayments: 0,
      },
      options: [quarterOption],
    },
  })
  mocks.listReceiptPacks.mockResolvedValue({
    success: true,
    data: [
      {
        id: 'old',
        label: 'Q3 2026 (exported 3 November 2026)',
        kind: 'baseline',
        status: 'sent',
        sentAt: '2026-11-03T14:30:00Z',
        sentByName: 'Peter',
        downloadedAt: null,
      },
    ],
  })
  mocks.markReceiptPackSent.mockResolvedValue({ success: true, data: { periodEnd: '2026-12-31', label: 'Q4 2026' } })
  mocks.setReceiptsLockDate.mockResolvedValue({ success: true })
  // jsdom cannot follow a download link; the click is all the dialog needs.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  URL.createObjectURL = vi.fn(() => 'blob:x')
  URL.revokeObjectURL = vi.fn()
})

describe('AccountantPackDialog', () => {
  it('shows the quarter, the late counts in plain words and the past packs', async () => {
    renderDialog()

    expect(
      await screen.findByText(/Q4 2026: 412 payments\. Late additions: 3 receipts added, 1 receipt removed, 1 category changed\./)
    ).toBeInTheDocument()
    expect(await screen.findByText(/Q3 2026 \(exported 3 November 2026\)/)).toBeInTheDocument()
    expect(screen.getByText(/3 November 2026 by Peter/)).toBeInTheDocument()
  })

  it('keeps Mark as sent disabled until a recorded full download', async () => {
    const user = userEvent.setup()
    global.fetch = vi.fn().mockResolvedValue(
      zipResponse({ 'X-Receipts-Pack-Id': 'pk1', 'X-Receipts-Pack-Recorded': 'true', 'X-Receipts-Pack-Full': 'true' })
    )
    renderDialog()

    const mark = await screen.findByRole('button', { name: 'Mark as sent' })
    expect(mark).toBeDisabled()
    expect(screen.getByText(/Download the pack first/)).toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: 'Download pack' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeEnabled())
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(url).toBe('/api/receipts/export')
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ year: 2026, quarter: 4 }) })
  })

  it('explains why a pack that was not recorded cannot be marked sent', async () => {
    const user = userEvent.setup()
    global.fetch = vi.fn().mockResolvedValue(zipResponse({ 'X-Receipts-Pack-Recorded': 'false', 'X-Receipts-Pack-Full': 'true' }))
    renderDialog()

    await user.click(await screen.findByRole('button', { name: 'Download pack' }))

    expect(await screen.findByText(/could not be recorded, so it cannot be marked as sent/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeDisabled()
  })

  it('explains why a pack that is not full cannot be marked sent', async () => {
    const user = userEvent.setup()
    global.fetch = vi.fn().mockResolvedValue(
      zipResponse({ 'X-Receipts-Pack-Id': 'pk1', 'X-Receipts-Pack-Recorded': 'true', 'X-Receipts-Pack-Full': 'false' })
    )
    renderDialog(false)

    await user.click(await screen.findByRole('button', { name: 'Download pack' }))

    expect(await screen.findByText('Only a full pack downloaded by a super admin can be marked sent.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeDisabled()
  })

  it('offers to move the lock date after marking sent, and moves it on Yes', async () => {
    const user = userEvent.setup()
    global.fetch = vi.fn().mockResolvedValue(
      zipResponse({ 'X-Receipts-Pack-Id': 'pk1', 'X-Receipts-Pack-Recorded': 'true', 'X-Receipts-Pack-Full': 'true' })
    )
    renderDialog()

    await user.click(await screen.findByRole('button', { name: 'Download pack' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Mark as sent' }))

    expect(await screen.findByText('Move the lock date to 31 December 2026?')).toBeInTheDocument()
    expect(mocks.markReceiptPackSent).toHaveBeenCalledWith('pk1')

    await user.click(screen.getByRole('button', { name: 'Yes' }))
    expect(await screen.findByText(/Lock date is now 31 December 2026/)).toBeInTheDocument()
    expect(mocks.setReceiptsLockDate).toHaveBeenCalledWith('2026-12-31')
  })

  it('leaves the lock date alone on Not now', async () => {
    const user = userEvent.setup()
    global.fetch = vi.fn().mockResolvedValue(
      zipResponse({ 'X-Receipts-Pack-Id': 'pk1', 'X-Receipts-Pack-Recorded': 'true', 'X-Receipts-Pack-Full': 'true' })
    )
    renderDialog()

    await user.click(await screen.findByRole('button', { name: 'Download pack' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark as sent' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Mark as sent' }))
    await user.click(await screen.findByRole('button', { name: 'Not now' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Not now' })).not.toBeInTheDocument())
    expect(mocks.setReceiptsLockDate).not.toHaveBeenCalled()
  })
})
