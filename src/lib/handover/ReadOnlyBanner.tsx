'use client'

import { usePathname } from 'next/navigation'
import { readOnlyBanner, type HandoverShell } from './shell'

interface ReadOnlyBannerProps {
  handover?: HandoverShell
}

/** Shown above a screen whose module has moved to the new app. Renders nothing otherwise. */
export function ReadOnlyBanner({ handover }: ReadOnlyBannerProps): React.ReactElement | null {
  const banner = readOnlyBanner(usePathname() ?? '/', handover)
  if (!banner) return null
  return (
    <div role="status" className="mb-4 rounded-md border border-warning bg-warning-soft px-4 py-3 text-sm text-text">
      <strong>{banner.label} has moved to the new app.</strong> This screen is read only: changes
      made here are refused, even if a message says you do not have permission.{' '}
      {banner.href ? <a className="underline" href={banner.href}>Open it in the new app</a> : null}
    </div>
  )
}
