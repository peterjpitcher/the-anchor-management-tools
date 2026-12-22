'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { revalidatePath, revalidateTag } from 'next/cache';
import { z } from 'zod'
import { getErrorMessage } from '@/lib/errors';
import { checkUserPermission } from './rbac';
import { logAuditEvent } from './audit';
import { isProtectedShortLinkSlug, protectedShortLinkReason } from '@/lib/short-links/routing';
import {
  ShortLinkService,
  CreateShortLinkSchema,
  UpdateShortLinkSchema,
  GetShortLinkVolumeAdvancedSchema,
} from '@/services/short-links';

// Returns a friendly error message when the short link backs a critical
// customer-facing flow (e.g. the 'feedback' review funnel) and must not be
// edited or deleted from the UI; null when the link is safe to change.
async function getProtectedShortLinkError(id: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('short_links')
    .select('short_code')
    .eq('id', id)
    .maybeSingle();

  if (error) throw error;
  if (data && isProtectedShortLinkSlug(data.short_code)) {
    return `The "${data.short_code}" link ${protectedShortLinkReason(data.short_code)}, so it can't be changed or removed here.`;
  }
  return null;
}

// Create a short link
export async function createShortLink(data: z.infer<typeof CreateShortLinkSchema>) {
  try {
    const supabase = await createClient();

    // Check permissions for staff users (for now, any authenticated user can create)
    const [{ data: { user } }, canManage] = await Promise.all([
      supabase.auth.getUser(),
      checkUserPermission('short_links', 'manage'),
    ]);
    if (!user) {
      return { error: 'Authentication required' };
    }

    if (!canManage) {
      return { error: 'You do not have permission to manage short links' };
    }
    
    // Validate input
    const validatedData = CreateShortLinkSchema.parse({
      ...data,
      expires_at: data.expires_at ?? undefined,
    });
    
    const result = await ShortLinkService.createShortLink(validatedData, user.id);

    await logAuditEvent({
      operation_type: 'create',
      resource_type: 'short_link',
      resource_id: result.id || result.short_code,
      operation_status: 'success',
      user_id: user.id,
      additional_info: {
        short_code: result.short_code,
        destination: validatedData.destination_url,
        link_type: validatedData.link_type,
        already_exists: result.already_exists === true
      }
    });

    revalidatePath('/short-links');
    revalidateTag('dashboard', { expire: 0 })

    return { 
      success: true, 
      data: {
        short_code: result.short_code,
        full_url: result.full_url,
        already_exists: result.already_exists === true
      }
    };
  } catch (error: unknown) {
    console.error('Short link creation error:', error);
    if (error instanceof z.ZodError) {
      return { error: error.errors[0].message };
    }
    return { error: getErrorMessage(error) };
  }
}

export async function getShortLinks(page: number = 1, pageSize: number = 50, includeSystem: boolean = false, search?: string) {
  try {
    const canView = await checkUserPermission('short_links', 'view');
    if (!canView) {
      return { error: 'You do not have permission to view short links' };
    }

    const result = await ShortLinkService.getShortLinks(page, pageSize, includeSystem, search);
    return {
      success: true,
      data: result.data,
      total: result.total,
      linkTotal: result.linkTotal,
      page: result.page,
      pageSize: result.pageSize,
    };
  } catch (error: unknown) {
    console.error('Failed to list short links:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function updateShortLink(input: z.infer<typeof UpdateShortLinkSchema>) {
  try {
    const supabase = await createClient();
    const [{ data: { user } }, canManage] = await Promise.all([
      supabase.auth.getUser(),
      checkUserPermission('short_links', 'manage'),
    ]);
    if (!user) {
      return { error: 'Authentication required' };
    }

    if (!canManage) {
      return { error: 'You do not have permission to manage short links' };
    }

    const validated = UpdateShortLinkSchema.parse(input);

    const protectedError = await getProtectedShortLinkError(validated.id);
    if (protectedError) {
      return { error: protectedError };
    }

    const updated = await ShortLinkService.updateShortLink(validated);

    await logAuditEvent({
      operation_type: 'update',
      resource_type: 'short_link',
      resource_id: validated.id,
      operation_status: 'success',
      user_id: user.id,
      new_values: {
        destination_url: validated.destination_url,
        link_type: validated.link_type,
        expires_at: validated.expires_at
      }
    });

    revalidatePath('/short-links');
    revalidateTag('dashboard', { expire: 0 })

    return { success: true, data: updated };
  } catch (error: unknown) {
    console.error('Short link update error:', error);
    if (error instanceof z.ZodError) {
      return { error: error.errors[0].message };
    }
    return { error: getErrorMessage(error) };
  }
}

export async function deleteShortLink(id: string) {
  try {
    const supabase = await createClient();
    const [{ data: { user } }, canManage] = await Promise.all([
      supabase.auth.getUser(),
      checkUserPermission('short_links', 'manage'),
    ]);
    if (!user) {
      return { error: 'Authentication required' };
    }

    if (!canManage) {
      return { error: 'You do not have permission to manage short links' };
    }

    const protectedError = await getProtectedShortLinkError(id);
    if (protectedError) {
      return { error: protectedError };
    }

    const existing = await ShortLinkService.deleteShortLink(id);

    await logAuditEvent({
      operation_type: 'delete',
      resource_type: 'short_link',
      resource_id: id,
      operation_status: 'success',
      user_id: user.id,
      old_values: {
        short_code: existing.short_code,
        destination_url: existing.destination_url
      }
    });

    revalidatePath('/short-links');
    revalidateTag('dashboard', { expire: 0 })

    return { success: true };
  } catch (error: unknown) {
    console.error('Short link delete error:', error);
    return { error: getErrorMessage(error) };
  }
}

// Create a short link from a server action. Internal system code should call
// ShortLinkService.createShortLinkInternal directly, not this exposed action.
async function createShortLinkInternal(data: {
  destination_url: string;
  link_type: string;
  metadata?: Record<string, any>;
  expires_at?: string;
}) {
  try {
    const supabase = await createClient();
    const [{ data: { user } }, canManage] = await Promise.all([
      supabase.auth.getUser(),
      checkUserPermission('short_links', 'manage'),
    ]);
    if (!user) return { error: 'Authentication required' };
    if (!canManage) return { error: 'You do not have permission to manage short links' };

    const result = await ShortLinkService.createShortLinkInternal(data);
    return { success: true, data: result };
  } catch (error: unknown) {
    console.error('Internal short link error:', error);
    return { error: `Failed to create short link: ${getErrorMessage(error)}` };
  }
}

// Get or create a UTM variant for a parent short link
export async function getOrCreateUtmVariant(parentId: string, channelKey: string) {
  try {
    const supabase = await createClient();
    const [{ data: { user } }, canManage] = await Promise.all([
      supabase.auth.getUser(),
      checkUserPermission('short_links', 'manage'),
    ]);
    if (!user) return { error: 'Authentication required' };
    if (!canManage) return { error: 'You do not have permission to manage short links' };

    const result = await ShortLinkService.getOrCreateUtmVariant(parentId, channelKey, user.id);

    if (!result.already_exists) {
      await logAuditEvent({
        operation_type: 'create',
        resource_type: 'short_link',
        resource_id: result.id,
        operation_status: 'success',
        user_id: user.id,
        additional_info: {
          short_code: result.short_code,
          channel: channelKey,
          parent_link_id: parentId,
          type: 'utm_variant',
        },
      });
    }

    revalidatePath('/short-links');
    return { success: true, data: result };
  } catch (error: unknown) {
    console.error('UTM variant creation error:', error);
    return { error: getErrorMessage(error) };
  }
}

// Get analytics for a short link
export async function getShortLinkAnalytics(shortCode: string) {
  try {
    const supabase = await createClient();
    const [{ data: { user } }, canView] = await Promise.all([
      supabase.auth.getUser(),
      checkUserPermission('short_links', 'view'),
    ]);
    if (!user) {
      return { error: 'Authentication required' };
    }

    if (!canView) {
      return { error: 'You do not have permission to view short link analytics' };
    }
    
    const data = await ShortLinkService.getShortLinkAnalytics(shortCode);
    return { success: true, data };
  } catch (error: unknown) {
    console.error('Analytics error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getShortLinkAnalyticsSummary(shortCode: string, days: number = 30) {
  try {
    const canView = await checkUserPermission('short_links', 'view');
    if (!canView) {
      return { error: 'You do not have permission to view short link analytics' };
    }

    const data = await ShortLinkService.getShortLinkAnalyticsSummary(shortCode, days);
    return { success: true, data };
  } catch (error: unknown) {
    console.error('Analytics summary error:', error);
    return { error: getErrorMessage(error) };
  }
}

async function getShortLinkVolume(days: number = 30) {
  try {
    const canView = await checkUserPermission('short_links', 'view');
    if (!canView) {
      return { error: 'You do not have permission to view short link analytics' };
    }

    const data = await ShortLinkService.getShortLinkVolume(days);
    return { success: true, data };
  } catch (error: unknown) {
    console.error('Short link volume error:', error);
    return { error: getErrorMessage(error) };
  }
}

export async function getShortLinkVolumeAdvanced(
  input: z.input<typeof GetShortLinkVolumeAdvancedSchema>
) {
  try {
    const canView = await checkUserPermission('short_links', 'view');
    if (!canView) {
      return { error: 'You do not have permission to view short link analytics' };
    }

    const validated = GetShortLinkVolumeAdvancedSchema.parse(input);
    const data = await ShortLinkService.getShortLinkVolumeAdvanced(validated);
    return { success: true, data };
  } catch (error: unknown) {
    console.error('Short link advanced volume error:', error);
    if (error instanceof z.ZodError) {
      return { error: error.errors[0]?.message || 'Invalid analytics range' };
    }
    return { error: getErrorMessage(error) };
  }
}

export async function getLegacyDomainUsage(days: number = 90) {
  try {
    const canView = await checkUserPermission('short_links', 'view');
    if (!canView) {
      return { error: 'You do not have permission to view short link analytics' };
    }

    const validatedDays = z.number().int().min(1).max(730).parse(days);
    const data = await ShortLinkService.getLegacyDomainUsage(validatedDays);
    return { success: true, data };
  } catch (error: unknown) {
    console.error('Legacy domain usage error:', error);
    if (error instanceof z.ZodError) {
      return { error: error.errors[0]?.message || 'Invalid legacy usage range' };
    }
    return { error: getErrorMessage(error) };
  }
}
