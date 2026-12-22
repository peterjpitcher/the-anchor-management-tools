import { logger } from '@/lib/logger'
import { MessageService } from '@/services/messages'
import type { CustomerCommunication } from '@/types/communications'
import { CustomerMessagesCard } from './CustomerMessagesCard'

interface CustomerMessagesSectionProps {
  customerId: string
  customerName: string
  canReply: boolean
  canMarkRead: boolean
}

/**
 * The message thread, read on the server and streamed in under its own Suspense boundary, so
 * the rest of the customer page never waits for it. The page renders this only for staff with
 * messages view; nobody else causes a read.
 */
export async function CustomerMessagesSection({
  customerId,
  customerName,
  canReply,
  canMarkRead,
}: CustomerMessagesSectionProps): Promise<React.JSX.Element> {
  let messages: CustomerCommunication[] = []
  let hasMore = false
  let error: string | null = null
  try {
    const page = await MessageService.getCustomerMessages(customerId)
    messages = page.messages
    hasMore = page.hasMore
  } catch (cause) {
    logger.error('Failed to load customer messages', {
      error: cause instanceof Error ? cause : new Error(String(cause)),
      metadata: { customerId },
    })
    error = 'Failed to load messages'
  }

  return (
    <CustomerMessagesCard
      customerId={customerId}
      customerName={customerName}
      canReply={canReply}
      canMarkRead={canMarkRead}
      initialMessages={messages}
      initialHasMore={hasMore}
      initialError={error}
    />
  )
}
