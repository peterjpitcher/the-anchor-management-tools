import { redirect } from 'next/navigation'

interface PageProps {
  params: Promise<{
    id: string
  }>
}

/**
 * Items is no longer a separate page: the booking page lists, adds, edits, reorders and removes
 * the booking's items. This stays so old links, bookmarks and past emails still land there.
 */
export default async function PrivateBookingItemsRedirect({ params }: PageProps): Promise<never> {
  const { id } = await params
  redirect(`/private-bookings/${encodeURIComponent(id)}`)
}
