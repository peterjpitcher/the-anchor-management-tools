'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, CardBody, CardHeader, toast } from '@/ds'
import { MessageThread } from '@/components/features/messages/MessageThread'
import { markMessagesAsRead } from '@/app/actions/messageActions'
import type { CustomerCommunication } from '@/types/communications'
import { loadCustomerThreadPage } from '../_lib/thread-actions'
import { useThreadRefreshListener } from '../_lib/thread-refresh'
import { mergeNewestPage } from '../_lib/thread-merge'

interface CustomerMessagesCardProps {
  customerId: string
  customerName: string
  canReply: boolean
  /** Marking as read needs messages manage or send_transactional, as markMessagesAsRead checks. */
  canMarkRead: boolean
  initialMessages: CustomerCommunication[]
  initialHasMore: boolean
  initialError: string | null
}

function isUnreadInbound(message: CustomerCommunication): boolean {
  if (message.direction !== 'inbound') return false
  if (message.channel === 'email') return !message.staff_read_at
  if (message.channel === 'sms' || message.channel === 'whatsapp') return !message.read_at
  return false
}

export function CustomerMessagesCard({
  customerId,
  customerName,
  canReply,
  canMarkRead,
  initialMessages,
  initialHasMore,
  initialError,
}: CustomerMessagesCardProps): React.JSX.Element {
  const [messages, setMessages] = useState<CustomerCommunication[]>(initialMessages)
  // Whether anything older than the oldest message on screen is left to load.
  const [hasOlder, setHasOlder] = useState(initialHasMore)
  const [olderLoaded, setOlderLoaded] = useState(false)
  const [error, setError] = useState<string | null>(initialError)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const markedFor = useRef<string | null>(null)

  // A server re-render (after any save on the page) brings a fresh newest page.
  useEffect(() => {
    setMessages((current) => mergeNewestPage(current, initialMessages))
    if (!olderLoaded) setHasOlder(initialHasMore)
    setError(initialError)
    // olderLoaded is read, not watched: only new server data should run this.
  }, [initialMessages, initialHasMore, initialError])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      const result = await loadCustomerThreadPage(customerId)
      if (!result.success) {
        setError(result.error)
        return
      }
      setError(null)
      setMessages((current) => mergeNewestPage(current, result.messages))
      if (!olderLoaded) setHasOlder(result.hasMore)
    } catch {
      setError('Failed to load messages')
    } finally {
      setRefreshing(false)
    }
  }, [customerId, olderLoaded])

  useThreadRefreshListener(customerId, () => {
    void refresh()
  })

  const loadOlder = useCallback(async () => {
    const oldest = messages[0]
    if (!oldest) return
    setLoadingOlder(true)
    try {
      const result = await loadCustomerThreadPage(customerId, { createdAt: oldest.created_at, id: oldest.id })
      if (!result.success) {
        toast.error(result.error)
        return
      }
      setOlderLoaded(true)
      setHasOlder(result.hasMore)
      setMessages((current) => {
        const ids = new Set(current.map((message) => message.id))
        return [...result.messages.filter((message) => !ids.has(message.id)), ...current]
      })
    } catch {
      toast.error('Failed to load older messages')
    } finally {
      setLoadingOlder(false)
    }
  }, [customerId, messages])

  // Marked as read once the thread is on screen, never holding up the page. Each set of unread
  // messages is marked once; the server re-render that follows brings them back read.
  useEffect(() => {
    if (!canMarkRead) return
    const unread = messages.filter(isUnreadInbound).map((message) => message.id)
    if (unread.length === 0) return
    const signature = unread.join(',')
    if (markedFor.current === signature) return
    markedFor.current = signature
    void markMessagesAsRead(customerId).catch(() => {
      // A failed mark leaves the badge as it was; the thread itself is unaffected.
    })
  }, [canMarkRead, customerId, messages])

  return (
    <Card className="min-w-0">
      <CardHeader
        title="Messages"
        action={
          <Button variant="secondary" size="sm" onClick={() => void refresh()} loading={refreshing}>
            Refresh
          </Button>
        }
      />
      {error ? (
        <CardBody className="border-b border-border">
          <Alert tone="danger" title="Messages could not be loaded">
            {error}. Use Refresh to try again.
          </Alert>
        </CardBody>
      ) : null}
      {hasOlder && messages.length > 0 ? (
        <div className="flex justify-center border-b border-border px-pad-card py-2">
          <Button variant="secondary" size="sm" onClick={() => void loadOlder()} loading={loadingOlder}>
            Load Older Messages
          </Button>
        </div>
      ) : null}
      <MessageThread
        messages={messages}
        customerId={customerId}
        customerName={customerName}
        canReply={canReply}
        onMessageSent={() => {
          void refresh()
        }}
      />
    </Card>
  )
}
