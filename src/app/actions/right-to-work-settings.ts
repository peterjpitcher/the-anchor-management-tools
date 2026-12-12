'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { logAuditEvent } from '@/app/actions/audit'
import { checkUserPermission } from '@/app/actions/rbac'
import { createClient } from '@/lib/supabase/server'
import {
  RIGHT_TO_WORK_ENFORCE_SETTING_KEY,
  readRightToWorkEnforceSetting,
  writeRightToWorkEnforceSetting,
} from '@/lib/employees/right-to-work-loader'

/**
 * The right to work "enforce for everyone" switch (owner decision, 12 December 2026). Off by
 * default. While off, only people who finished onboarding since the release are refused a rota
 * shift or a clock-in without a valid recorded check; switched on, existing staff are too.
 *
 * Reading and changing it need `employees:manage` (super_admin and manager), and every change is
 * audited. Permission failures throw, as the rest of the app's actions do. The setting itself is
 * in src/lib/employees/right-to-work-loader.ts.
 */

export interface RightToWorkEnforceSwitch {
  enabled: boolean
  /** When the setting was last saved, or null when it has never been set (off). */
  updatedAt: string | null
  /** Whether the signed-in user may change it. */
  canChange: boolean
}

const SetSwitchSchema = z.object({ enabled: z.boolean() }).strict()

async function currentUser(): Promise<{ id: string; email: string | null } | null> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  return user ? { id: user.id, email: user.email ?? null } : null
}

/** employees:manage. The switch as stored. A failed read comes back as an error, never as "off". */
export async function getRightToWorkEnforceSwitch(): Promise<{ success?: true; data?: RightToWorkEnforceSwitch; error?: string }> {
  const user = await currentUser()
  if (!user) throw new Error('Unauthorized')
  if (!(await checkUserPermission('employees', 'manage', user.id))) throw new Error('Insufficient permissions')

  const setting = await readRightToWorkEnforceSetting()
  if (!setting.readable) {
    console.error('[right-to-work] Could not read the enforce setting:', setting.error)
    return { error: 'The right to work setting could not be read. Please try again.' }
  }
  return { success: true, data: { enabled: setting.enabled, updatedAt: setting.updatedAt, canChange: true } }
}

/** employees:manage. Switches enforcement for everyone on or off, and records who did it. */
export async function setRightToWorkEnforceSwitch(input: { enabled: boolean }): Promise<{ success?: true; data?: { enabled: boolean }; error?: string }> {
  const user = await currentUser()
  if (!user) throw new Error('Unauthorized')
  if (!(await checkUserPermission('employees', 'manage', user.id))) throw new Error('Insufficient permissions')

  const parsed = SetSwitchSchema.safeParse(input)
  if (!parsed.success) return { error: 'Choose on or off.' }

  const before = await readRightToWorkEnforceSetting()
  try {
    await writeRightToWorkEnforceSetting(parsed.data.enabled)
  } catch (error) {
    console.error('[right-to-work] Could not save the enforce setting:', error)
    await logAuditEvent({
      user_id: user.id,
      ...(user.email ? { user_email: user.email } : {}),
      operation_type: 'update',
      resource_type: 'right_to_work_settings',
      resource_id: RIGHT_TO_WORK_ENFORCE_SETTING_KEY,
      operation_status: 'failure',
      error_message: error instanceof Error ? error.message : String(error),
      new_values: { enabled: parsed.data.enabled },
    })
    return { error: 'The setting could not be saved. Please try again.' }
  }

  await logAuditEvent({
    user_id: user.id,
    ...(user.email ? { user_email: user.email } : {}),
    operation_type: 'update',
    resource_type: 'right_to_work_settings',
    resource_id: RIGHT_TO_WORK_ENFORCE_SETTING_KEY,
    operation_status: 'success',
    old_values: { enabled: before.readable ? before.enabled : null },
    new_values: { enabled: parsed.data.enabled },
  })
  revalidatePath('/employees')
  revalidatePath('/rota')
  return { success: true, data: { enabled: parsed.data.enabled } }
}
