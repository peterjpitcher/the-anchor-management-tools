'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getCurrentUser } from '@/lib/audit-helpers'
import { formatPhoneForStorage } from '@/lib/phone'
import { TILL_ROLES, tillRoleOf, type TillRole } from '@/lib/till/staff'

/**
 * The Till panel on the employee page (OJ-EPOS spec part 2 section 15.9 item 2): the person's till
 * role, whether they may use the till, and, for a manager, the phone the till texts approval links
 * to. Stored in till_staff_access; no row means role Staff, till allowed, no phone. The till reads
 * it through GET /api/till/staff.
 *
 * Whoever may edit employees may read and change it.
 */

export interface TillStaffAccessSettings {
  tillRole: TillRole
  isEnabled: boolean
  approvalPhone: string | null
  /** False when no row exists yet and the defaults are shown. */
  saved: boolean
}

const E164_PATTERN = /^\+[1-9][0-9]{7,14}$/
const UUID = z.string().uuid()

/** Loads the panel's settings. A failed read is an error, never the defaults. */
export async function getTillStaffAccess(
  employeeId: string,
): Promise<{ success?: boolean; data?: TillStaffAccessSettings; error?: string }> {
  if (!(await checkUserPermission('employees', 'edit'))) {
    return { error: 'You do not have permission to change till access.' }
  }
  if (!UUID.safeParse(employeeId).success) return { error: 'Employee not found.' }

  const { data, error } = await createAdminClient()
    .from('till_staff_access')
    .select('till_role, is_enabled, approval_phone')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) {
    console.error('[till_staff_access] Loading till access failed', { employeeId, code: error.code, message: error.message })
    return { error: 'Could not load till access. Refresh the page to try again.' }
  }

  return {
    success: true,
    data: {
      tillRole: tillRoleOf(data?.till_role),
      isEnabled: data?.is_enabled !== false,
      approvalPhone: data?.approval_phone ?? null,
      saved: Boolean(data),
    },
  }
}

const updateSchema = z.object({
  employeeId: UUID,
  tillRole: z.enum(TILL_ROLES),
  isEnabled: z.boolean(),
  approvalPhone: z.string().trim().max(40).nullable().optional(),
})

export type UpdateTillStaffAccessInput = z.input<typeof updateSchema>

/** The approval phone in E.164, null when blank, or an error for something that is not a phone. */
function normaliseApprovalPhone(value: string | null | undefined): { ok: true; phone: string | null } | { ok: false } {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return { ok: true, phone: null }
  try {
    const phone = formatPhoneForStorage(trimmed)
    return E164_PATTERN.test(phone) ? { ok: true, phone } : { ok: false }
  } catch {
    return { ok: false }
  }
}

/** Saves the panel. Upserts the one row for the employee and records who changed it. */
export async function updateTillStaffAccess(
  input: UpdateTillStaffAccessInput,
): Promise<{ success?: boolean; error?: string }> {
  if (!(await checkUserPermission('employees', 'edit'))) {
    return { error: 'You do not have permission to change till access.' }
  }

  const parsed = updateSchema.safeParse(input)
  if (!parsed.success) return { error: 'Choose a till role and whether they can use the till.' }
  const { employeeId, tillRole, isEnabled } = parsed.data

  // Only a manager has an approval phone; for anyone else it is cleared, so a number never sits
  // unseen on a record the till would not use it for.
  let approvalPhone: string | null = null
  if (tillRole === 'manager') {
    const phone = normaliseApprovalPhone(parsed.data.approvalPhone)
    if (!phone.ok) return { error: 'Enter the approval phone as a full mobile number, for example 07700 900123 or +44 7700 900123.' }
    approvalPhone = phone.phone
  }

  const userInfo = await getCurrentUser()
  const db = createAdminClient()

  const { data: before, error: beforeError } = await db
    .from('till_staff_access')
    .select('till_role, is_enabled, approval_phone')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (beforeError) {
    console.error('[till_staff_access] Reading till access before saving failed', { employeeId, code: beforeError.code, message: beforeError.message })
    return { error: 'Could not save till access. Please try again.' }
  }

  const { error } = await db.from('till_staff_access').upsert(
    {
      employee_id: employeeId,
      till_role: tillRole,
      is_enabled: isEnabled,
      approval_phone: approvalPhone,
      updated_at: new Date().toISOString(),
      updated_by: userInfo.user_id,
    },
    { onConflict: 'employee_id' },
  )
  if (error) {
    console.error('[till_staff_access] Saving till access failed', { employeeId, code: error.code, message: error.message })
    if (error.code === '23503') return { error: 'Employee not found.' }
    return { error: 'Could not save till access. Please try again.' }
  }

  // The phone itself is not copied into the audit trail; whether one is set is enough.
  await logAuditEvent({
    ...(userInfo.user_id && { user_id: userInfo.user_id }),
    ...(userInfo.user_email && { user_email: userInfo.user_email }),
    operation_type: 'update_till_access',
    resource_type: 'employee',
    resource_id: employeeId,
    operation_status: 'success',
    old_values: before
      ? { till_role: before.till_role, is_enabled: before.is_enabled, approval_phone_set: Boolean(before.approval_phone) }
      : undefined,
    new_values: { till_role: tillRole, is_enabled: isEnabled, approval_phone_set: Boolean(approvalPhone) },
  })

  revalidatePath(`/employees/${employeeId}`)
  return { success: true }
}
