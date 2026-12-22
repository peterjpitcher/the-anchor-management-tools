import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CustomerCommunication } from '@/types/communications'

const mocks = vi.hoisted(() => ({
  loadCustomerThreadPage: vi.fn(),
  markMessagesAsRead: vi.fn(async () => ({ success: true })),
}))

vi.mock('@/app/(authenticated)/customers/[id]/_lib/thread-actions', () => ({
  loadCustomerThreadPage: mocks.loadCustomerThreadPage,
}))
vi.mock('@/app/actions/messageActions', () => ({ markMessagesAsRead: mocks.markMessagesAsRead }))
vi.mock('@/components/features/messages/MessageThread', () => ({
  MessageThread: ({ messages }: { messages: CustomerCommunication[] }) => (
    <ol data-testid="thread">
      {messages.map((message) => (
        <li key={message.id}>{message.id}</li>
      ))}
    </ol>
  ),
}))

import { CustomerMessagesCard } from '@/app/(authenticated)/customers/[id]/_components/CustomerMessagesCard'
import { requestThreadRefresh } from '@/app/(authenticated)/customers/[id]/_lib/thread-refresh'

function message(id: string, createdAt: string, extra: Partial<CustomerCommunication> = {}): CustomerCommunication {
  return {
    id,
    created_at: createdAt,
    direction: 'outbound',
    channel: 'sms',
    read_at: null,
    staff_read_at: null,
    ...extra,
  } as CustomerCommunication
}

const PAGE = [message('m2', '2026-01-02T10:00:00.000Z'), message('m3', '2026-01-03T10:00:00.000Z')]

function renderCard(props: Partial<React.ComponentProps<typeof CustomerMessagesCard>> = {}) {
  return render(
    <CustomerMessagesCard
      customerId="cust-1"
      customerName="Ann"
      canReply
      canMarkRead
      initialMessages={PAGE}
      initialHasMore
      initialError={null}
      {...props}
    />
  )
}

function threadIds() {
  return Array.from(screen.getByTestId('thread').querySelectorAll('li')).map((item) => item.textContent)
}

describe('CustomerMessagesCard', () => {
  beforeEach(() => vi.clearAllMocks())

  it('loads the page older than the oldest message shown and puts it on top', async () => {
    mocks.loadCustomerThreadPage.mockResolvedValueOnce({
      success: true,
      messages: [message('m1', '2026-01-01T10:00:00.000Z')],
      hasMore: false,
    })
    renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Load Older Messages' }))

    await waitFor(() => expect(threadIds()).toEqual(['m1', 'm2', 'm3']))
    expect(mocks.loadCustomerThreadPage).toHaveBeenCalledWith('cust-1', {
      createdAt: '2026-01-02T10:00:00.000Z',
      id: 'm2',
    })
    expect(screen.queryByRole('button', { name: 'Load Older Messages' })).not.toBeInTheDocument()
  })

  it('marks unread inbound messages as read once, after the thread is on screen', async () => {
    const unread = [...PAGE, message('m4', '2026-01-04T10:00:00.000Z', { direction: 'inbound' })]
    const { rerender } = renderCard({ initialMessages: unread })
    await waitFor(() => expect(mocks.markMessagesAsRead).toHaveBeenCalledWith('cust-1'))

    rerender(
      <CustomerMessagesCard
        customerId="cust-1"
        customerName="Ann"
        canReply
        canMarkRead
        initialMessages={[...unread]}
        initialHasMore
        initialError={null}
      />
    )
    expect(mocks.markMessagesAsRead).toHaveBeenCalledTimes(1)
  })

  it('does not try to mark as read without the permission markMessagesAsRead checks', async () => {
    renderCard({
      canMarkRead: false,
      initialMessages: [message('m4', '2026-01-04T10:00:00.000Z', { direction: 'inbound' })],
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.markMessagesAsRead).not.toHaveBeenCalled()
  })

  it('reloads the newest page when another block asks (an email was sent)', async () => {
    mocks.loadCustomerThreadPage.mockResolvedValueOnce({
      success: true,
      messages: [...PAGE, message('email:5', '2026-01-05T10:00:00.000Z', { channel: 'email' })],
      hasMore: true,
    })
    renderCard()

    act(() => requestThreadRefresh('cust-1'))

    await waitFor(() => expect(threadIds()).toEqual(['m2', 'm3', 'email:5']))
    expect(mocks.loadCustomerThreadPage).toHaveBeenCalledWith('cust-1')
  })

  it('shows a failed load as an error, not as an empty thread', () => {
    renderCard({ initialMessages: [], initialHasMore: false, initialError: 'Failed to load messages' })
    expect(screen.getByText('Messages could not be loaded')).toBeInTheDocument()
  })
})
