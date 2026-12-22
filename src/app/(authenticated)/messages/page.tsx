import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { checkUserPermission } from '@/app/actions/rbac'
import { getMessages } from '@/app/actions/messagesActions'
import { PageLayout } from '@/ds'
import { MessagesClient } from './_components/MessagesClient'

export default async function MessagesPage() {
  const canViewMessages = await checkUserPermission('messages', 'view')
  if (!canViewMessages) {
    redirect('/unauthorized')
  }

  // The first page of the inbox is read here, so the list arrives with the page instead of after
  // a second round trip from the browser. MessagesClient keeps polling from there.
  const initialData = await getMessages()

  // MessagesClient reads the selected conversation from `?customer=`, and
  // useSearchParams needs a Suspense boundary above it. The fallback keeps the
  // page header in place while the inbox loads.
  return (
    <Suspense fallback={<PageLayout title="Messages" loading />}>
      <MessagesClient initialData={initialData} />
    </Suspense>
  )
}
