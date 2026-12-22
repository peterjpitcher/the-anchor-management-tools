import { redirect } from 'next/navigation'

import { checkUserPermission } from '@/app/actions/rbac'
import { getMarketingSettings } from '@/app/actions/marketing-campaigns'
import { Alert, PageLayout } from '@/ds'
import { getMarketingConfig } from '@/lib/email/marketing/config'

import { marketingLayout } from '../_shared/nav'
import { MarketingSettingsClient } from './MarketingSettingsClient'

export const dynamic = 'force-dynamic'

export default async function MarketingSettingsPage() {
  // One wave: getMarketingSettings authorises itself (marketing view), so starting it
  // alongside the manage check exposes nothing, and nothing renders until the check passes.
  const [canManage, settingsResult] = await Promise.all([
    checkUserPermission('marketing', 'manage'),
    getMarketingSettings(),
  ])
  if (!canManage) redirect('/unauthorized')

  if (settingsResult.error || !settingsResult.data) {
    return (
      <PageLayout {...marketingLayout('settings', { canManageSettings: true })} containerSize="md">
        <Alert tone="danger" title="Could not load marketing settings">
          {settingsResult.error ?? 'Something went wrong. Refresh to try again.'}
        </Alert>
      </PageLayout>
    )
  }

  // Read on the server: these come from environment variables, which a client component
  // cannot see and must never be handed the raw values of.
  const config = getMarketingConfig()
  const readiness = config.ok
    ? { ok: true as const, from: config.from, replyTo: config.replyTo ?? null }
    : { ok: false as const, missing: config.missing }

  return (
    <MarketingSettingsClient settings={settingsResult.data} readiness={readiness} />
  )
}
