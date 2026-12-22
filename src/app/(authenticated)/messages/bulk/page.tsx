import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { getActiveEventCategories } from '@/app/actions/event-categories'
import { parseBulkMessageCustomerIds } from '@/lib/bulk-messages/customer-selection'
import { addMonthsToIsoDate, getTodayIsoDate } from '@/lib/dateUtils'
import { EventCategory } from '@/types/event-categories'
import BulkMessagesClient from './BulkMessagesClient'

export const metadata = {
  title: 'Bulk Messages | The Anchor',
}

interface EventOption {
  id: string
  name: string
  date: string
}

interface BulkMessagesPageProps {
  searchParams?: Promise<{
    customerIds?: string | string[]
  }>
}

export default async function BulkMessagesPage({ searchParams }: BulkMessagesPageProps) {
  const canSendMessages = await checkUserPermission('messages', 'send_marketing')
  if (!canSendMessages) {
    redirect('/unauthorized')
  }

  const resolvedSearchParams = searchParams ? await searchParams : {}
  const initialCustomerIds = parseBulkMessageCustomerIds(resolvedSearchParams.customerIds)

  const supabase = await createClient()

  // The event filter offers every future event and the last 12 months, newest first. Oldest
  // first with a 500 cap used to fill the list with old events and drop the upcoming ones.
  const eventsFromIso = addMonthsToIsoDate(getTodayIsoDate(), -12)
  const [{ data: eventsData, error: eventsError }, categoriesResult] = await Promise.all([
    supabase
      .from('events')
      .select('id, name, date')
      .gte('date', eventsFromIso)
      .order('date', { ascending: false })
      .limit(1000),
    getActiveEventCategories(),
  ])

  if (eventsError) {
    console.error('Error loading events:', eventsError)
  }

  if (categoriesResult.error) {
    console.error('Error loading event categories:', categoriesResult.error)
  }

  const events: EventOption[] = eventsData || []
  const categories: EventCategory[] = (categoriesResult.data as EventCategory[]) || []

  return (
    <BulkMessagesClient
      events={events}
      categories={categories}
      initialCustomerIds={initialCustomerIds}
    />
  )
}
