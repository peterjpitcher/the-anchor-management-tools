import { redirect } from 'next/navigation'

import { checkUserPermission } from '@/app/actions/rbac'
import { listMarketingTags } from '@/app/actions/marketing-contacts'

import { NewCampaignClient } from './NewCampaignClient'

export const dynamic = 'force-dynamic'

export default async function NewMarketingCampaignPage() {
  // One wave: the tag read authorises itself (marketing view), so starting it alongside the
  // checks exposes nothing, and nothing renders until both checks have passed.
  const [canView, canCreate, canSend, tagsResult] = await Promise.all([
    checkUserPermission('marketing', 'view'),
    checkUserPermission('marketing', 'create'),
    checkUserPermission('marketing', 'send'),
    listMarketingTags(),
  ])
  if (!canView || !canCreate) redirect('/unauthorized')

  return <NewCampaignClient tags={tagsResult.data ?? []} canSend={canSend} />
}
