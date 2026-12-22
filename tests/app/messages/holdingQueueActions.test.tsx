// The holding queue's Link and Ignore controls: only for messages:manage (the service refuses
// everyone else), and Ignore asks first because it takes the message out of the queue for good.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ignoreMock = vi.hoisted(() => vi.fn())
const getUnmatchedCommunicationsMock = vi.hoisted(() => vi.fn())
const checkUserPermissionMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/messages/holding',
}))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: checkUserPermissionMock }))
vi.mock('@/services/communications', () => ({
  CommunicationsService: { getUnmatchedCommunications: getUnmatchedCommunicationsMock },
}))
vi.mock('@/app/actions/communications', () => ({
  ignoreUnmatchedCommunicationAction: ignoreMock,
  linkUnmatchedCommunicationAction: vi.fn(),
}))
vi.mock('@/components/features/customers/CustomerSearchInput', () => ({ default: () => null }))

import HoldingQueuePage from '@/app/(authenticated)/messages/holding/page'
import { HoldingQueueActions } from '@/app/(authenticated)/messages/holding/_components/HoldingQueueActions'

const ROW = {
  id: 'msg-1',
  channel: 'sms',
  received_at: '2026-09-26T13:30:00Z',
  from_address: '+447700900123',
  to_address: '+447700900456',
  subject: null,
  body_text: 'Can I move my booking?',
  attachments: [],
  candidate_customer_ids: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  ignoreMock.mockResolvedValue({ success: true })
  getUnmatchedCommunicationsMock.mockResolvedValue([ROW])
})

describe('holding queue controls', () => {
  it('hides Link and Ignore from a user without messages:manage', async () => {
    checkUserPermissionMock.mockImplementation(async (_module: string, action: string) => action === 'view')
    render(await HoldingQueuePage())

    expect(screen.getByText('Can I move my booking?')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Link' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ignore' })).not.toBeInTheDocument()
  })

  it('shows them to a manager', async () => {
    checkUserPermissionMock.mockResolvedValue(true)
    render(await HoldingQueuePage())

    expect(screen.getByRole('button', { name: 'Link' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ignore' })).toBeInTheDocument()
  })

  it('asks before ignoring, and ignores only once confirmed', async () => {
    render(<HoldingQueueActions unmatchedId="msg-1" />)

    fireEvent.click(screen.getByRole('button', { name: 'Ignore' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Ignore this message?')
    expect(ignoreMock).not.toHaveBeenCalled()

    const confirm = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent === 'Ignore')!
    fireEvent.click(confirm)
    await waitFor(() => expect(ignoreMock).toHaveBeenCalledTimes(1))
    expect((ignoreMock.mock.calls[0][0] as FormData).get('unmatchedId')).toBe('msg-1')
  })
})
