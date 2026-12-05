import { redirect } from 'next/navigation'

interface PageProps {
  params: Promise<{
    id: string
  }>
}

/**
 * Communications is now the "Sent and scheduled by the system" section of the Messages page.
 * This stays so old links, bookmarks and past emails still land in the right place.
 */
export default async function PrivateBookingCommunicationsRedirect({ params }: PageProps): Promise<never> {
  const { id } = await params
  redirect(`/private-bookings/${encodeURIComponent(id)}/messages#system`)
}
