import { createAdminClient } from '@/lib/supabase/admin';
import { headers } from 'next/headers';
import type { Database } from '@/types/database';
import { getMcpActingContext } from '@/lib/mcp/acting-context';

/**
 * Marks an entry written during an /api/mcp or till request, so the audit trail tells an agent's
 * or the till's change from one made in the browser by the same account.
 */
function withMcpMarker(info: Record<string, any> | undefined): Record<string, any> | null {
  const acting = getMcpActingContext();
  if (!acting) return info ?? null;
  const marker = acting.channel === 'till' ? 'via_till' : 'via_mcp';
  return { ...(info ?? {}), [marker]: { key: acting.keyName } };
}

export interface AuditLogParams {
  user_id?: string;
  user_email?: string;
  operation_type: string;
  resource_type: string;
  resource_id?: string;
  operation_status: 'success' | 'failure';
  error_message?: string;
  old_values?: Record<string, any>;
  new_values?: Record<string, any>;
  additional_info?: Record<string, any>;
}

export class AuditService {
  /**
   * The request details AuditService adds to a row (address, browser and the agent or till marker),
   * for a database function that writes its own audit row inside its transaction (LA18: the cash-up
   * take-over). Same rules as writeAuditEvent, so the two kinds of row read alike.
   */
  static async requestContext(): Promise<{ ip_address: string; user_agent: string; additional_info: Record<string, unknown> }> {
    const headersList = await headers();
    const forwardedFor = headersList.get('x-forwarded-for');
    const realIp = headersList.get('x-real-ip');
    return {
      ip_address: forwardedFor?.split(',')[0] || realIp || 'Unknown',
      user_agent: headersList.get('user-agent') || 'Unknown',
      additional_info: withMcpMarker(undefined) ?? {},
    };
  }

  /**
   * Writes the audit row and throws if it was not saved. For a change whose audit row is the only
   * record left afterwards (a permanent delete): the caller must not go ahead without it.
   */
  static async logAuditEventOrThrow(params: AuditLogParams): Promise<void> {
    await AuditService.writeAuditEvent(params, true);
  }

  static async logAuditEvent(params: AuditLogParams) {
    await AuditService.writeAuditEvent(params, false);
  }

  private static async writeAuditEvent(params: AuditLogParams, required: boolean): Promise<void> {
    try {
      const supabase = createAdminClient();
      const headersList = await headers();
      
      // Get client info
      const userAgent = headersList.get('user-agent') || 'Unknown';
      const forwardedFor = headersList.get('x-forwarded-for');
      const realIp = headersList.get('x-real-ip');
      const ip = forwardedFor?.split(',')[0] || realIp || 'Unknown';
      
      // If we have user_id but no user_email, try to look it up
      let user_email = params.user_email;
      if (params.user_id && !user_email) {
        const { data: userResponse, error: userLookupError } = await supabase.auth.admin.getUserById(params.user_id);

        if (!userLookupError) {
          const email = userResponse?.user?.email;
          if (email) {
            user_email = email;
          }
        }
      }

      // Create audit log entry
      const payload = {
        user_id: params.user_id ?? null,
        user_email: user_email ?? null,
        operation_type: params.operation_type,
        resource_type: params.resource_type,
        resource_id: params.resource_id ?? null,
        operation_status: params.operation_status,
        error_message: params.error_message ?? null,
        old_values: params.old_values ?? null,
        new_values: params.new_values ?? null,
        additional_info: withMcpMarker(params.additional_info),
        ip_address: ip,
        user_agent: userAgent,
      } satisfies Database['public']['Tables']['audit_logs']['Insert'];

      const { error } = await supabase
        .from('audit_logs')
        .insert(payload);

      if (error) {
        console.error('Failed to create audit log:', error);
        if (required) throw new Error(`Audit log not saved: ${error.message}`);
      }
    } catch (error) {
      console.error('Exception in audit logging:', error);
      if (required) throw error;
    }
  }
}
