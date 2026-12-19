import type { ApiKey, WithApiAuthOptions } from '@/lib/api/auth'
import type { ApiKeyScope } from '@/lib/api/scopes'

/**
 * The scope for the routes that create marketing short links (/api/marketing/meta-ads-link and
 * /api/marketing/social-post-links). Held by name: the `*` wildcard does not open it.
 */
export const MARKETING_LINKS_SCOPE: ApiKeyScope = 'write:marketing_links'

/**
 * The scopes those routes asked for before December 2026. Both are read scopes, yet the routes
 * write short links, so any website or read-only key could create them. Kept as a fallback only
 * until the caller's key (CheersAI) holds MARKETING_LINKS_SCOPE; then remove this and guard the
 * routes on MARKETING_LINKS_SCOPE alone with a named-scope guard like withTillTablesAuth.
 */
export const LEGACY_MARKETING_LINKS_SCOPES: ApiKeyScope[] = ['read:events', 'read:menu']

export const MARKETING_LINKS_AUTH_OPTIONS: WithApiAuthOptions = { orScopeByName: MARKETING_LINKS_SCOPE }

/** Logs a warning when a key got in through the legacy read scopes rather than the new one. */
export function warnIfLegacyMarketingLinksKey(apiKey: Pick<ApiKey, 'id' | 'name' | 'permissions'>, route: string): void {
  if (apiKey.permissions?.includes(MARKETING_LINKS_SCOPE)) return
  console.warn('[API Auth] Marketing short links created with legacy read scopes; grant write:marketing_links', {
    route,
    apiKeyId: apiKey.id,
    apiKeyName: apiKey.name,
  })
}
