import { createHash } from 'crypto';
import { headers } from 'next/headers';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { NextResponse } from 'next/server';
import type { ApiKeyScope } from '@/lib/api/scopes';
import { logger } from '@/lib/logger';
import { checkSharedRateLimit } from '@/lib/upstash-limiter';

export interface ApiKey {
  id: string;
  name: string;
  permissions: string[];
  rate_limit: number;
  is_active: boolean;
  expires_at?: string | null;
}

export async function hashApiKey(key: string): Promise<string> {
  return createHash('sha256').update(key).digest('hex');
}

export async function generateApiKey(): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return 'anch_' + Buffer.from(bytes).toString('base64url');
}

/**
 * The three genuinely different answers to "is this caller authenticated?".
 *
 * `unavailable` is the one that used to be missing. Collapsing a database
 * failure into `invalid` made an outage indistinguishable from a forged key,
 * and callers that treat "not authenticated" as "anonymous browser" then drew
 * exactly the wrong conclusion: the public booking routes sent a website
 * request to their Turnstile gate and rejected the guest for failing a bot
 * check they had actually passed. Follows the same convention as
 * checkRateLimit, which already returns null so callers can fail explicitly.
 */
export type ApiKeyAuthState = 'authenticated' | 'anonymous' | 'unavailable';

type ApiKeyResolution =
  | { state: 'authenticated'; key: ApiKey }
  | { state: 'anonymous' }
  | { state: 'unavailable' };

async function resolveApiKey(apiKey: string | null): Promise<ApiKeyResolution> {
  if (!apiKey) {
    return { state: 'anonymous' };
  }

  // Use admin client for API key validation since api_keys table requires elevated permissions
  const supabase = createAdminClient();
  const keyHash = await hashApiKey(apiKey);

  const { data, error } = await supabase
    .from('api_keys')
    .select('id, name, permissions, rate_limit, is_active, expires_at, last_used_at')
    .eq('key_hash', keyHash)
    .eq('is_active', true);

  if (error) {
    // Infrastructure, not the caller. Say so, rather than blaming the key.
    console.error('[API Auth] Failed to validate API key');
    return { state: 'unavailable' };
  }

  if (!data || data.length === 0) {
    return { state: 'anonymous' };
  }

  if (data.length > 1) {
    console.error('[API Auth] Duplicate active API key hashes detected');
  }

  const keyData = data[0];

  // Check expiry
  if (keyData.expires_at && new Date(keyData.expires_at) < new Date()) {
    console.warn('[API Auth] Rejected expired API key', { id: keyData.id });
    return { state: 'anonymous' };
  }

  // Fire-and-forget, and at most once every few minutes per key: the website calls on every page
  // view, and a write per request bought nothing over a write per five minutes.
  if (shouldTouchLastUsed(keyData.last_used_at)) Promise.resolve(
    supabase
      .from('api_keys')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', keyData.id)
      .select('id')
      .maybeSingle()
  )
    .then(({ error: updateError, data: updatedKey }) => {
      if (updateError) {
        console.error('[API Auth] Failed to update API key last_used_at');
      } else if (!updatedKey) {
        console.error('[API Auth] API key disappeared before last_used_at could be updated');
      }
    })
    .catch((err: unknown) =>
      console.warn('[API Auth] Failed to update last_used_at', {
        error: err instanceof Error ? err.message : String(err),
      })
    );

  const { last_used_at: _lastUsedAt, ...key } = keyData;
  return { state: 'authenticated', key: key as ApiKey };
}

/** How stale `api_keys.last_used_at` may get before a request refreshes it. */
export const LAST_USED_REFRESH_MS = 5 * 60 * 1000;

export function shouldTouchLastUsed(lastUsedAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!lastUsedAt) return true;
  const last = Date.parse(lastUsedAt);
  return !Number.isFinite(last) || now - last >= LAST_USED_REFRESH_MS;
}

/**
 * Back-compatible wrapper. Treats `unavailable` as "no key", which is the old
 * behaviour, so callers that only care whether they hold a usable key are
 * unchanged. Anything that must tell an outage apart from a bad key should use
 * resolveApiKey or getApiKeyAuthState instead.
 */
async function validateApiKey(apiKey: string | null): Promise<ApiKey | null> {
  const resolution = await resolveApiKey(apiKey);
  return resolution.state === 'authenticated' ? resolution.key : null;
}

/**
 * Whether a key is inside its hourly allowance (`api_keys.rate_limit` requests in a sliding hour).
 *
 * Counted in Upstash when it is configured: one Redis call instead of a count(*) over api_usage on
 * every request. When Upstash is not configured or fails, it counts the usage log as before.
 * Returns `null` when neither can answer so callers fail closed explicitly, as before.
 */
export async function checkRateLimit(apiKeyId: string, limit: number): Promise<boolean | null> {
  if (Number.isFinite(limit)) {
    const shared = await checkSharedRateLimit({
      prefix: 'api-key-hourly',
      window: '1 h',
      max: limit,
      identifier: apiKeyId,
    });
    if (shared) return !shared.limited;
  }
  return checkRateLimitFromUsageLog(apiKeyId, limit);
}

async function checkRateLimitFromUsageLog(apiKeyId: string, limit: number): Promise<boolean | null> {
  const supabase = createAdminClient();
  
  // Count requests in the last hour
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  
  const { count, error } = await supabase
    .from('api_usage')
    .select('*', { count: 'exact', head: true })
    .eq('api_key_id', apiKeyId)
    .gte('created_at', oneHourAgo);

  if (error) {
    console.error('[API Auth] Rate limit check failed; blocking request (fail closed)', {
      apiKeyId,
      error: error.message,
    });
    return null;
  }

  return (count || 0) < limit;
}

async function logApiUsage(
  apiKeyId: string,
  endpoint: string,
  method: string,
  statusCode: number,
  responseTime: number
) {
  const supabase = createAdminClient();
  const headersList = await headers();
  
  const { error } = await supabase.from('api_usage').insert({
    api_key_id: apiKeyId,
    endpoint,
    method,
    status_code: statusCode,
    response_time_ms: responseTime,
    ip_address: headersList.get('x-forwarded-for') || headersList.get('x-real-ip'),
    user_agent: headersList.get('user-agent'),
  });

  if (error) {
    throw error;
  }
}

const DEFAULT_CORS_ALLOWED_ORIGIN = 'https://www.the-anchor.pub';
const DEFAULT_CORS_ALLOWED_HEADERS = 'Content-Type, Authorization, X-API-Key, Idempotency-Key, X-Turnstile-Token';

function parseCorsAllowedOrigins(): string[] {
  return (process.env.CORS_ALLOWED_ORIGIN ?? DEFAULT_CORS_ALLOWED_ORIGIN)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function getCorsAllowedOrigin(requestOrigin?: string | null): string {
  const allowedOrigins = parseCorsAllowedOrigins();

  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    return requestOrigin;
  }

  return allowedOrigins[0] ?? DEFAULT_CORS_ALLOWED_ORIGIN;
}

export function createCorsPreflightResponse({
  request,
  methods = 'GET, POST, OPTIONS',
  allowedHeaders = DEFAULT_CORS_ALLOWED_HEADERS,
}: {
  request?: Request;
  methods?: string;
  allowedHeaders?: string;
} = {}) {
  return new Response(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': getCorsAllowedOrigin(request?.headers.get('origin')),
      'Access-Control-Allow-Methods': methods,
      'Access-Control-Allow-Headers': allowedHeaders,
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    },
  });
}

/**
 * How a response may be stored by caches.
 *
 * `private` exists for routes whose body depends on the caller's scopes. Those
 * must never sit in a shared cache: two keys asking for the same URL get
 * different bodies, and a cached copy of one would be served to the other. It
 * also drops the ETag, because a validator on a scope-dependent body invites
 * exactly the same cross-serving through a 304.
 */
export type ApiCacheMode = 'public' | 'private';

export function createApiResponse(
  data: any,
  status: number = 200,
  headers: Record<string, string> = {},
  method?: string,
  cacheMode: ApiCacheMode = 'public'
) {
  // Normalise payload so consumers always see a success/data envelope
  const payload =
    data && typeof data === 'object' && 'success' in data
      ? data
      : { success: true, data };

  const isGet = !method || method.toUpperCase() === 'GET' || method.toUpperCase() === 'OPTIONS'
  const isCacheable = isGet && cacheMode === 'public'
  const cacheControl = isCacheable
    ? 'public, max-age=60, stale-while-revalidate=120'
    : 'no-store'

  const corsOrigin = getCorsAllowedOrigin()

  const responseHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': cacheControl,
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': DEFAULT_CORS_ALLOWED_HEADERS,
    Vary: 'Origin',
    ...headers,
  }

  // Only include ETag for cacheable responses.
  //
  // This used to base64 the payload and keep the first 27 characters. 27 base64
  // characters cover about 20 bytes, and the payload is normalised just above
  // to `{ success: true, data }`, so those bytes were always the literal
  // `{"success":true,"dat`. Every endpoint therefore returned the same ETag,
  // and a client honouring If-None-Match could ask for /api/menu carrying an
  // ETag it got from /api/events and be told 304 Not Modified, then serve the
  // wrong cached body. Verified against production before changing it.
  //
  // Hashing the whole payload matches the pattern already used correctly in
  // src/app/api/portal/calendar-feed/route.ts.
  if (isCacheable) {
    responseHeaders['ETag'] = `"${createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex')
      .slice(0, 32)}"`
  }

  return NextResponse.json(payload, {
    status,
    headers: responseHeaders,
  });
}

/**
 * An error is never stored by a shared cache.
 *
 * The default used to be `public`, and createApiResponse treats a call with no
 * method as a GET, so every error built here went out as
 * `public, max-age=60, stale-while-revalidate=120`: a 401, a 404 for one
 * booking, a 503 during an outage. A proxy in front could keep serving the
 * outage for two minutes after it ended, or hand one caller's refusal to the
 * next. The `cacheMode` parameter stays so existing callers compile; `public`
 * can no longer be asked for by accident because it is no longer the default.
 */
export function createErrorResponse(
  message: string, 
  code: string, 
  status: number = 400,
  details?: any,
  cacheMode: ApiCacheMode = 'private'
) {
  return createApiResponse(
    {
      success: false,
      error: {
        code,
        message,
        ...(details && { details }),
      },
    },
    status,
    {},
    undefined,
    cacheMode
  );
}

/**
 * True only when the request carries an API key that actually validates.
 *
 * Public endpoints use this to decide whether to skip the Turnstile bot check.
 * Testing for the mere presence of an x-api-key or authorization header is not
 * enough: neither header is authenticated by anyone, so any anonymous caller
 * could defeat the CAPTCHA by sending "x-api-key: anything".
 */
export async function isApiKeyAuthenticated(headersList: Headers): Promise<boolean> {
  return (await getApiKeyAuthState(headersList)) === 'authenticated';
}

/**
 * As isApiKeyAuthenticated, but keeps `unavailable` distinct from `anonymous`.
 *
 * Use this wherever "not authenticated" is about to be read as "an anonymous
 * browser", because that inference is only safe for `anonymous`. A caller that
 * presented a key we could not check is not a browser, and must not be handed
 * a bot challenge it was never given the means to answer.
 */
export async function getApiKeyAuthState(headersList: Headers): Promise<ApiKeyAuthState> {
  const apiKey = extractApiKey(headersList);
  if (!apiKey) {
    return 'anonymous';
  }
  return (await resolveApiKey(apiKey)).state;
}

function extractApiKey(headersList: Headers): string | null {
  const xApiKey = headersList.get('x-api-key')?.trim();
  if (xApiKey) {
    return xApiKey;
  }

  const authHeader = headersList.get('authorization')?.trim();
  if (!authHeader) {
    return null;
  }

  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  return bearerMatch?.[1]?.trim() || null;
}

function safePathname(url: string | null | undefined): string {
  if (!url) {
    return '/';
  }

  try {
    return new URL(url).pathname || '/';
  } catch {
    return '/';
  }
}

function normalizeRequestMethod(method: string | null | undefined): string {
  const normalized = method?.trim().toUpperCase();
  if (!normalized) {
    return 'GET';
  }

  return /^[A-Z]+$/.test(normalized) ? normalized : 'GET';
}

function normalizeRequestUrl(url: string | null | undefined): string {
  if (!url) {
    return 'http://localhost/';
  }

  try {
    return new URL(url).toString();
  } catch {
    if (url.startsWith('/')) {
      return `http://localhost${url}`;
    }
    return 'http://localhost/';
  }
}

async function safeLogApiUsage(
  apiKeyId: string,
  endpoint: string,
  method: string,
  statusCode: number,
  responseTime: number
): Promise<void> {
  try {
    await logApiUsage(apiKeyId, endpoint, method, statusCode, responseTime);
  } catch {
    console.error('[API Auth] Failed to log API usage');
  }
}

export interface WithApiAuthOptions {
  /**
   * `private` for routes whose body depends on the caller's scopes. It applies
   * to the guard's own 401/403/429/503 replies too: a publicly cached 403 for
   * one key could otherwise be replayed to a key that does hold the scope.
   */
  cacheMode?: ApiCacheMode;
  /**
   * A scope that opens the route on its own when the key holds it by name. The `*` wildcard
   * does not count for it. For moving a route to a narrower scope without breaking a key that
   * still holds only the old ones: `requiredPermissions` stay the fallback until that key is
   * reissued.
   */
  orScopeByName?: ApiKeyScope;
}

/**
 * Whether a key may call a route: it holds `options.orScopeByName` by name, or every one of
 * `requiredPermissions` (each of which the `*` wildcard grants).
 */
export function keyHoldsPermissions(
  key: Pick<ApiKey, 'permissions'>,
  requiredPermissions: readonly ApiKeyScope[],
  options?: Pick<WithApiAuthOptions, 'orScopeByName'>
): boolean {
  if (options?.orScopeByName && key.permissions.includes(options.orScopeByName)) return true;
  return requiredPermissions.every(perm =>
    key.permissions.includes(perm) || key.permissions.includes('*')
  );
}

export async function withApiAuth(
  handler: (req: Request, apiKey: ApiKey) => Promise<Response>,
  // Typed against the one shared list, so a route cannot ask for a scope the
  // API keys screen is unable to grant. See src/lib/api/scopes.ts.
  requiredPermissions: ApiKeyScope[] = ['read:events'],
  request?: Request,
  options?: WithApiAuthOptions
): Promise<Response> {
  const cacheMode: ApiCacheMode = options?.cacheMode ?? 'public';
  const startTime = Date.now();
  const headersList = await headers();
  const apiKey = extractApiKey(headersList);
  const resolution = await resolveApiKey(apiKey);

  // An outage is not a bad key. Answering 401 here sent integrators hunting for
  // a credential problem that did not exist, and matched what checkRateLimit
  // already does below when its own backing store is unreachable.
  if (resolution.state === 'unavailable') {
    return createErrorResponse(
      'Authentication is temporarily unavailable',
      'AUTH_UNAVAILABLE',
      503,
      undefined,
      cacheMode
    );
  }

  if (resolution.state === 'anonymous') {
    return createErrorResponse('Invalid or missing API key', 'UNAUTHORIZED', 401, undefined, cacheMode);
  }

  const validatedKey = resolution.key;

  // Check permissions
  const hasPermissions = keyHoldsPermissions(validatedKey, requiredPermissions, options);
  
  if (!hasPermissions) {
    const endpoint = safePathname(request?.url || headersList.get('x-url'));
    const method = normalizeRequestMethod(request?.method || headersList.get('x-method'));
    const responseTime = Date.now() - startTime;
    console.warn('[API Auth] Rejected API key with insufficient permissions', {
      apiKeyId: validatedKey.id,
      apiKeyName: validatedKey.name,
      endpoint,
      requiredPermissions,
      grantedPermissions: validatedKey.permissions,
    });
    safeLogApiUsage(
      validatedKey.id,
      endpoint,
      method,
      403,
      responseTime
    ).catch(err =>
      console.warn('[API Auth] Failed to log forbidden API usage', {
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return createErrorResponse('Insufficient permissions', 'FORBIDDEN', 403, undefined, cacheMode);
  }
  
  // Check rate limit
  const withinLimit = await checkRateLimit(validatedKey.id, validatedKey.rate_limit);

  if (withinLimit === null) {
    return createErrorResponse(
      'Rate limiting is temporarily unavailable',
      'RATE_LIMIT_UNAVAILABLE',
      503,
      undefined,
      cacheMode
    );
  }
  
  if (!withinLimit) {
    return createErrorResponse(
      'Rate limit exceeded', 
      'RATE_LIMIT_EXCEEDED', 
      429,
      undefined,
      cacheMode
    );
  }
  
  try {
    const fallbackUrl = normalizeRequestUrl(headersList.get('x-url'));
    const fallbackMethod = normalizeRequestMethod(headersList.get('x-method'));
    const req = request || new Request(fallbackUrl, { method: fallbackMethod });
    const response = await handler(req, validatedKey);
    const responseTime = Date.now() - startTime;
    
    // Fire-and-forget — don't block the response for observational logging
    safeLogApiUsage(
      validatedKey.id,
      safePathname(req.url),
      req.method || fallbackMethod,
      response.status,
      responseTime
    ).catch(err =>
      console.warn('[API Auth] Failed to log API usage', {
        error: err instanceof Error ? err.message : String(err),
      })
    );

    return response;
  } catch (error) {
    const responseTime = Date.now() - startTime;
    const crashedEndpoint = safePathname(request?.url || headersList.get('x-url'));
    const crashedMethod = normalizeRequestMethod(request?.method || headersList.get('x-method'));

    // Say what went wrong before answering 500 (BK-115). This used to answer "Internal server
    // error" with nothing recorded, so a crash after PayPal had taken a guest's money left no
    // trace of its cause.
    logger.error('API route crashed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: {
        endpoint: crashedEndpoint,
        method: crashedMethod,
        apiKeyId: validatedKey.id,
      },
    });

    // Fire-and-forget — don't block the error response for observational logging
    safeLogApiUsage(
      validatedKey.id,
      safePathname(request?.url || headersList.get('x-url')),
      headersList.get('x-method') || 'GET',
      500,
      responseTime
    ).catch(err =>
      console.warn('[API Auth] Failed to log API usage', {
        error: err instanceof Error ? err.message : String(err),
      })
    );

    return createErrorResponse(
      'Internal server error',
      'INTERNAL_ERROR',
      500,
      undefined,
      cacheMode
    );
  }
}

/** The one scope that opens /api/mcp. See src/lib/api/scopes.ts. */
export const MCP_SCOPE: ApiKeyScope = 'mcp:full';

/**
 * The guard for /api/mcp, the agent bridge.
 *
 * Same answers as withApiAuth for the same failures (503 when the key or the rate limit cannot
 * be checked, 401 for a bad key, 429 over the limit), with one deliberate difference: the '*'
 * wildcard does NOT grant MCP access. The bridge acts as the owner's own account, so a key must
 * hold `mcp:full` by name. Five switched-off keys hold '*'; reactivating one must not hand it
 * the owner's account.
 *
 * `label` names the call for the usage log, for example `/api/mcp/run_action:invoices.voidInvoice`,
 * so `api_usage` shows which agent ran what. Arguments and results are never logged.
 */
export async function withMcpAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, MCP_SCOPE, 'This key does not have agent access', handler);
}

/**
 * The guard for /api/mcp/takings, the takings widget's way in. Same answers as withMcpAuth, and the
 * '*' wildcard does not open it: the pub's sales figures go only to a key that holds `read:takings`
 * by name. That key opens nothing else (owner decision, 15 December 2026).
 */
export async function withTakingsAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, 'read:takings', 'This key does not have takings access', handler);
}

/** The one scope that opens /api/till/foh/*. See src/lib/api/scopes.ts. */
export const TILL_FOH_SCOPE: ApiKeyScope = 'till:foh';

/**
 * The guard for /api/till/foh/*, the till's way into the FOH screens' routes. Same answers as
 * withMcpAuth, and for the same reason the '*' wildcard does not open it: the till acts as the
 * shared FOH login, sees guest phone numbers and can send texts, so a key must hold `till:foh`
 * by name.
 */
export async function withTillFohAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, TILL_FOH_SCOPE, 'This key does not have till access', handler);
}

/** The scopes that open /api/till/staff and its per-person routes. See src/lib/api/scopes.ts. */
export type TillStaffScope = Extract<ApiKeyScope, 'read:till_staff' | 'write:till_staff_pin' | 'write:till_staff_clock'>

/**
 * The guard for /api/till/staff/*, the till's staff list, first PIN and clock routes. Same answers
 * as withMcpAuth, and the '*' wildcard does not open it: the staff list carries PIN hashes, and
 * the clock route trusts the key as the identity check, so a key must hold the scope by name.
 */
export async function withTillStaffAuth(
  request: Request,
  label: string,
  scope: TillStaffScope,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, scope, 'This key does not have till staff access', handler);
}

/**
 * The guard for GET /api/till/tables, the till's list of the pub's tables. Same answers as
 * withTillStaffAuth: the '*' wildcard does not open it, so a key must hold `read:till_tables`
 * by name and the till's own key is the only one that should.
 */
export async function withTillTablesAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, 'read:till_tables', 'This key does not have till tables access', handler);
}

/**
 * The guard for GET /api/till/trading-days, the till's opening hours and daily sales targets. Same
 * answers as withTillTablesAuth: the '*' wildcard does not open it, so a key must hold
 * `read:till_trading_days` by name, like every other till scope (owner decision, 5 December 2026).
 */
export async function withTillTradingDaysAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(
    request,
    label,
    'read:till_trading_days',
    'This key does not have till trading days access',
    handler
  );
}

/**
 * The guard for POST /api/till/alerts, the till's way of asking for an alert email or text. Same
 * answers as withTillStaffAuth, and the '*' wildcard does not open it: a key must hold
 * `write:till_alerts` by name, so the website's key can never send a till alert.
 */
export async function withTillAlertsAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, 'write:till_alerts', 'This key does not have till alerts access', handler);
}

/** The scopes that open /api/till/cashups/{session_date}. See src/lib/api/scopes.ts. */
export type TillCashupScope = Extract<ApiKeyScope, 'read:till_cashup' | 'write:till_cashup'>;

/**
 * The guard for /api/till/cashups/{session_date}, the till's cash-up write and read. Same answers
 * as withTillStaffAuth, and the '*' wildcard does not open it: a key must hold the scope by name,
 * so the website's key can never write a cash-up.
 */
export async function withTillCashupAuth(
  request: Request,
  label: string,
  scope: TillCashupScope,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(request, label, scope, 'This key does not have till cash-up access', handler);
}

/**
 * The guard for /api/till/bill-payments/*, the till's phone payments of part of a bill. Same
 * answers as withTillCashupAuth, and the '*' wildcard does not open it: a key must hold
 * `write:till_bill_payments` by name, so the website's key can never take or refund one.
 */
export async function withTillBillPaymentsAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(
    request,
    label,
    'write:till_bill_payments',
    'This key does not have till bill payment access',
    handler
  );
}

/**
 * The guard for POST /api/till/purchase-orders/send, the till's way of emailing a supplier order.
 * Same answers as withTillStaffAuth, and the '*' wildcard does not open it: a key must hold
 * `write:till_purchase_orders` by name, so the website's key can never send a supplier order.
 */
export async function withTillPurchaseOrderAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(
    request,
    label,
    'write:till_purchase_orders',
    'This key does not have till purchase order access',
    handler
  );
}

/**
 * The guard for POST /api/till/report-emails/send, the till's way of having a cash-up or weekly
 * sales email sent. Same answers as withTillStaffAuth, and the '*' wildcard does not open it: a key
 * must hold `write:till_report_emails` by name, so the website's key can never send a till report.
 */
export async function withTillReportEmailAuth(
  request: Request,
  label: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  return withNamedScopeAuth(
    request,
    label,
    'write:till_report_emails',
    'This key does not have till report email access',
    handler
  );
}

/** A key that must hold `scope` by name: '*' is not enough. */
async function withNamedScopeAuth(
  request: Request,
  label: string,
  scope: ApiKeyScope,
  refusal: string,
  handler: (apiKey: ApiKey) => Promise<Response>
): Promise<Response> {
  const startTime = Date.now();
  const resolution = await resolveApiKey(extractApiKey(request.headers));

  if (resolution.state === 'unavailable') {
    return createErrorResponse('Authentication is temporarily unavailable', 'AUTH_UNAVAILABLE', 503);
  }
  if (resolution.state === 'anonymous') {
    return createErrorResponse('Invalid or missing API key', 'UNAUTHORIZED', 401);
  }

  const key = resolution.key;
  const method = normalizeRequestMethod(request.method);

  if (!key.permissions.includes(scope)) {
    console.warn('[API Auth] Rejected key without a named scope', { apiKeyId: key.id, apiKeyName: key.name, scope });
    safeLogApiUsage(key.id, label, method, 403, Date.now() - startTime).catch(() => undefined);
    return createErrorResponse(refusal, 'FORBIDDEN', 403);
  }

  const withinLimit = await checkRateLimit(key.id, key.rate_limit);
  if (withinLimit === null) {
    return createErrorResponse('Rate limiting is temporarily unavailable', 'RATE_LIMIT_UNAVAILABLE', 503);
  }
  if (!withinLimit) {
    return createErrorResponse('Rate limit exceeded', 'RATE_LIMIT_EXCEEDED', 429);
  }

  try {
    const response = await handler(key);
    safeLogApiUsage(key.id, label, method, response.status, Date.now() - startTime).catch(() => undefined);
    return response;
  } catch (error) {
    logger.error('Named scope request crashed', {
      error: error instanceof Error ? error : new Error(String(error)),
      metadata: { label, apiKeyId: key.id, scope },
    });
    safeLogApiUsage(key.id, label, method, 500, Date.now() - startTime).catch(() => undefined);
    return createErrorResponse('Internal server error', 'INTERNAL_ERROR', 500);
  }
}
