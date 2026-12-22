import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ sendWinBackCampaign: vi.fn() }))

vi.mock('@/app/actions/customers', () => ({ sendWinBackCampaign: mocks.sendWinBackCampaign }))
vi.mock('@/ds/primitives/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

import {
  WinBackCampaign,
  describeWinBackSend,
  summariseWinBackResult,
} from '@/components/features/customers/WinBackCampaign'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendWinBackCampaign.mockImplementation(async ({ dryRun }: { dryRun: boolean }) =>
    dryRun ? { success: true, count: 42 } : { success: true, count: 42, sent: 40, skipped: 2 },
  )
})

function openCard() {
  render(<WinBackCampaign />)
  fireEvent.click(screen.getByRole('button', { name: 'Set Up Campaign' }))
}

describe('win-back campaign', () => {
  it('keeps Send disabled until a preview has run, and again after the message changes', async () => {
    openCard()
    const send = screen.getByRole('button', { name: 'Send Campaign' })
    expect(send).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByText('42 customers')).toBeInTheDocument()
    // The preview transition can still be pending for a render after the count shows.
    await waitFor(() => expect(send).toBeEnabled())
    expect(send).toHaveClass('bg-danger')

    fireEvent.change(screen.getByLabelText(/SMS message/), { target: { value: 'A different message' } })
    expect(send).toBeDisabled()
    expect(screen.getByText(/changed since the last preview/)).toBeInTheDocument()
  })

  it('invalidates the preview when the threshold changes', async () => {
    openCard()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByText('42 customers')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send Campaign' })).toBeEnabled())

    fireEvent.change(screen.getByLabelText(/Customers inactive for/), { target: { value: '12' } })
    expect(screen.getByRole('button', { name: 'Send Campaign' })).toBeDisabled()
  })

  it('shows the over-limit error instead of cutting the message off', () => {
    openCard()
    const textarea = screen.getByLabelText(/SMS message/)
    expect(textarea).not.toHaveAttribute('maxLength')
    fireEvent.change(textarea, { target: { value: 'x'.repeat(170) } })
    expect(screen.getByText('Message must be 160 characters or fewer.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled()
  })

  it('names the previewed count in a danger confirm and sends what was previewed', async () => {
    openCard()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByText('42 customers')
    // The preview transition can still be pending for a render after the count shows.
    const send = screen.getByRole('button', { name: 'Send Campaign' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/42 opted-in customers/)).toBeInTheDocument()
    const confirm = within(dialog).getByRole('button', { name: 'Send Campaign' })
    expect(confirm).toHaveClass('bg-danger')
    fireEvent.click(confirm)

    await waitFor(() =>
      expect(mocks.sendWinBackCampaign).toHaveBeenLastCalledWith(
        expect.objectContaining({ dryRun: false, inactiveSinceMonths: 6 }),
      ),
    )
  })
})

describe('win-back send summary', () => {
  it('reports queued batches when the server returns them, and ignores unknown fields', () => {
    const summary = summariseWinBackResult({ success: true, count: 300, sent: 0, skipped: 0, queued: 300, batchKey: 'x' })
    expect(summary.queued).toBe(300)
    expect(describeWinBackSend(summary)).toBe('Win-back campaign: 300 texts queued to send in batches (of 300 eligible).')
  })

  it('reports sends and skips from the current result shape', () => {
    expect(describeWinBackSend(summariseWinBackResult({ success: true, count: 42, sent: 40, skipped: 2 }))).toBe(
      'Win-back campaign: 40 texts sent, 2 skipped (of 42 eligible).',
    )
  })
})
