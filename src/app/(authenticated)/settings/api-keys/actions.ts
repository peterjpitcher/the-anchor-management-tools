'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { generateApiKey as genKey, hashApiKey } from '@/lib/api/auth'
import { logAuditEvent } from '@/app/actions/audit'
import { PermissionService } from '@/services/permission'
import {
  API_KEY_RATE_LIMIT_MAX,
  API_KEY_RATE_LIMIT_MIN,
  isGrantableApiKeyScope,
  isSuperAdminOnlyScope,
} from '@/lib/api/scopes'
import { z } from 'zod'
import type { ApiKeySummary } from '@/types/api'
import type { ActionType } from '@/types/rbac'
import type { User as SupabaseUser } from '@supabase/supabase-js'

type SettingsPermission = Extract<ActionType, 'view' | 'manage'>

type PermissionResult =
  | { error: string }
  | { user: SupabaseUser; admin: ReturnType<typeof createAdminClient> }

async function requireSettingsPermission(
  action: SettingsPermission,
): Promise<PermissionResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    return { error: 'Not authenticated' }
  }

  const admin = createAdminClient()
  const { data, error } = await admin.rpc('user_has_permission', {
    p_user_id: user.id,
    p_module_name: 'settings',
    p_action: action,
  })

  if (error) {
    console.error('Error verifying settings permissions:', error)
    return { error: 'Failed to verify permissions' }
  }

  if (data !== true) {
    return { error: 'Insufficient permissions' }
  }

  return { user, admin }
}

/** Every column the screen shows. key_hash is deliberately absent: it never leaves the server. */
const API_KEY_SUMMARY_COLUMNS =
  'id, name, description, permissions, rate_limit, is_active, last_used_at, expires_at, created_at, updated_at'

const DEFAULT_RATE_LIMIT = 1000

const apiKeyInputSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100, 'Name must be 100 characters or fewer'),
  description: z.string().trim().max(500, 'Description must be 500 characters or fewer').optional().default(''),
  permissions: z
    .array(z.string().refine(isGrantableApiKeyScope, { message: 'Unknown permission' }))
    .min(1, 'Choose at least one permission')
    .transform((values) => Array.from(new Set(values))),
  // Clamped rather than refused, so a key saved before the range existed can still be edited.
  rate_limit: z
    .coerce.number()
    .catch(DEFAULT_RATE_LIMIT)
    .transform((value) =>
      Number.isFinite(value)
        ? Math.min(API_KEY_RATE_LIMIT_MAX, Math.max(API_KEY_RATE_LIMIT_MIN, Math.round(value)))
        : DEFAULT_RATE_LIMIT,
    ),
})

type ApiKeyInput = z.infer<typeof apiKeyInputSchema>

function parseApiKeyInput(data: unknown): { data: ApiKeyInput } | { error: string } {
  const parsed = apiKeyInputSchema.safeParse(data)
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Invalid API key details' }
  }
  return { data: parsed.data }
}

/**
 * Refuses a change that adds a super-admin-only scope (mcp:full, read:takings, any till scope)
 * unless the caller is a super admin. Scopes the key already holds may be kept or removed by
 * anyone with settings:manage; only adding one needs a super admin. A failed role lookup refuses.
 */
async function assertMayGrantScopes(
  userId: string,
  requested: string[],
  existing: string[] = [],
): Promise<{ error: string } | null> {
  const added = requested.filter((scope) => isSuperAdminOnlyScope(scope) && !existing.includes(scope))
  if (added.length === 0) return null

  let isSuperAdmin = false
  try {
    isSuperAdmin = await PermissionService.isSuperAdmin(userId)
  } catch (error) {
    console.error('Error verifying super admin for API key scopes:', error)
    return { error: 'Failed to verify permissions' }
  }

  if (!isSuperAdmin) {
    return { error: `Only a super admin can grant: ${added.join(', ')}` }
  }
  return null
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** Whether the signed-in user is a super admin, for hiding the powerful scopes on the screen. */
export async function getApiKeyScopeAccess(): Promise<{ canGrantPowerfulScopes: boolean }> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { canGrantPowerfulScopes: false }
  try {
    return { canGrantPowerfulScopes: await PermissionService.isSuperAdmin(user.id) }
  } catch {
    return { canGrantPowerfulScopes: false }
  }
}

export async function getApiKeys(): Promise<{ data: ApiKeySummary[] } | { error: string }> {
  const permission = await requireSettingsPermission('view')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { admin } = permission

  const { data, error } = await admin
    .from('api_keys')
    .select(API_KEY_SUMMARY_COLUMNS)
    .order('created_at', { ascending: false })

  if (error) {
    console.error('Error loading API keys:', error)
    return { error: 'Failed to load API keys' }
  }

  return { data: (data ?? []) as unknown as ApiKeySummary[] }
}

export async function generateApiKey(
  input: { name: string; description: string; permissions: string[]; rate_limit: number },
): Promise<{ apiKey: ApiKeySummary; plainKey: string } | { error: string }> {
  const permission = await requireSettingsPermission('manage')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { admin, user } = permission

  const parsed = parseApiKeyInput(input)
  if ('error' in parsed) return parsed
  const data = parsed.data

  const scopeRefusal = await assertMayGrantScopes(user.id, data.permissions)
  if (scopeRefusal) return scopeRefusal

  try {
    const plainKey = await genKey()
    const keyHash = await hashApiKey(plainKey)

    const { data: apiKey, error } = await admin
      .from('api_keys')
      .insert({
        key_hash: keyHash,
        name: data.name,
        description: data.description || null,
        permissions: data.permissions,
        rate_limit: data.rate_limit,
        is_active: true,
      })
      .select(API_KEY_SUMMARY_COLUMNS)
      .single()

    if (error) {
      throw error
    }

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'create',
      resource_type: 'api_key',
      resource_id: apiKey.id,
      operation_status: 'success',
      new_values: {
        name: apiKey.name,
        description: apiKey.description,
        permissions: apiKey.permissions,
        rate_limit: apiKey.rate_limit,
        is_active: apiKey.is_active,
      },
    })

    return { apiKey: apiKey as unknown as ApiKeySummary, plainKey }
  } catch (error) {
    console.error('Error creating API key:', error)
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'create',
      resource_type: 'api_key',
      operation_status: 'failure',
      error_message: 'Failed to create API key',
      new_values: {
        name: data.name,
        description: data.description || null,
        permissions: data.permissions,
        rate_limit: data.rate_limit,
      },
    })
    return { error: 'Failed to create API key' }
  }
}

export async function updateApiKey(
  input: { id: string; name: string; description: string; permissions: string[]; rate_limit: number },
): Promise<{ success: true } | { error: string }> {
  const permission = await requireSettingsPermission('manage')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { admin, user } = permission

  const parsedId = z.string().uuid().safeParse(input?.id)
  if (!parsedId.success) return { error: 'API key not found' }
  const parsed = parseApiKeyInput(input)
  if ('error' in parsed) return parsed
  const data = { id: parsedId.data, ...parsed.data }

  try {
    const { data: existing, error: fetchError } = await admin
      .from('api_keys')
      .select(API_KEY_SUMMARY_COLUMNS)
      .eq('id', data.id)
      .maybeSingle()

    if (fetchError) throw fetchError
    if (!existing) return { error: 'API key not found' }

    const scopeRefusal = await assertMayGrantScopes(user.id, data.permissions, toStringArray(existing.permissions))
    if (scopeRefusal) return scopeRefusal

    const { error: updateError } = await admin
      .from('api_keys')
      .update({
        name: data.name,
        description: data.description || null,
        permissions: data.permissions,
        rate_limit: data.rate_limit,
      })
      .eq('id', data.id)

    if (updateError) throw updateError

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'api_key',
      resource_id: data.id,
      operation_status: 'success',
      old_values: {
        name: existing.name,
        description: existing.description,
        permissions: existing.permissions,
        rate_limit: existing.rate_limit,
      },
      new_values: {
        name: data.name,
        description: data.description || null,
        permissions: data.permissions,
        rate_limit: data.rate_limit,
      },
    })

    return { success: true }
  } catch (error) {
    console.error('Error updating API key:', error)
    return { error: 'Failed to update API key' }
  }
}

export async function revokeApiKey(
  keyId: string,
): Promise<{ success: true } | { error: string }> {
  const permission = await requireSettingsPermission('manage')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { admin, user } = permission

  try {
    const { data: existing, error: fetchError } = await admin
      .from('api_keys')
      .select(API_KEY_SUMMARY_COLUMNS)
      .eq('id', keyId)
      .maybeSingle()

    if (fetchError) {
      throw fetchError
    }

    if (!existing) {
      return { error: 'API key not found' }
    }

    if (existing.is_active === false) {
      return { error: 'API key already revoked' }
    }

    const { data: updated, error: updateError } = await admin
      .from('api_keys')
      .update({ is_active: false })
      .eq('id', keyId)
      .select(API_KEY_SUMMARY_COLUMNS)
      .maybeSingle()

    if (updateError) {
      throw updateError
    }
    if (!updated) {
      return { error: 'API key not found' }
    }

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'api_key',
      resource_id: keyId,
      operation_status: 'success',
      old_values: {
        is_active: existing.is_active,
      },
      new_values: {
        is_active: updated.is_active,
      },
    })

    return { success: true }
  } catch (error) {
    console.error('Error revoking API key:', error)
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'update',
      resource_type: 'api_key',
      resource_id: keyId,
      operation_status: 'failure',
      error_message: 'Failed to revoke API key',
    })
    return { error: 'Failed to revoke API key' }
  }
}

export async function deleteApiKey(
  keyId: string,
): Promise<{ success: true } | { error: string }> {
  const permission = await requireSettingsPermission('manage')
  if ('error' in permission) {
    return { error: permission.error }
  }

  const { admin, user } = permission

  try {
    const { data: existing, error: fetchError } = await admin
      .from('api_keys')
      .select(API_KEY_SUMMARY_COLUMNS)
      .eq('id', keyId)
      .maybeSingle()

    if (fetchError) throw fetchError
    if (!existing) return { error: 'API key not found' }

    const { error: deleteError } = await admin
      .from('api_keys')
      .delete()
      .eq('id', keyId)

    if (deleteError) throw deleteError

    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'delete',
      resource_type: 'api_key',
      resource_id: keyId,
      operation_status: 'success',
      old_values: {
        name: existing.name,
        description: existing.description,
        permissions: existing.permissions,
        rate_limit: existing.rate_limit,
        is_active: existing.is_active,
      },
    })

    return { success: true }
  } catch (error) {
    console.error('Error deleting API key:', error)
    await logAuditEvent({
      user_id: user.id,
      ...(user.email && { user_email: user.email }),
      operation_type: 'delete',
      resource_type: 'api_key',
      resource_id: keyId,
      operation_status: 'failure',
      error_message: 'Failed to delete API key',
    })
    return { error: 'Failed to delete API key' }
  }
}
