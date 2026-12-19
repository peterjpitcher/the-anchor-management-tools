'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { getCurrentUser } from '@/lib/audit-helpers'
import { formatDate, isValidIsoDate } from '@/lib/dateUtils'
import { syncBirthdayCalendarEvent } from '@/lib/google-calendar-birthdays'
import { createAdminClient } from '@/lib/supabase/admin'

export type RehireEmployeeStatus = 'Onboarding' | 'Active'

export type RehireEmployeeInput = {
  /** Their new first day, YYYY-MM-DD. */
  employmentStartDate: string
  /** Onboarding sends them through the onboarding link again; Active puts them straight back on. */
  status: RehireEmployeeStatus
  /** A new job title, when the role has changed. Left out, the old title stays. */
  jobTitle?: string
}

export type RehireEmployeeResult =
  | {
      success: true
      status: RehireEmployeeStatus
      /**
       * True when a login is still linked to the record (marking them as Former normally deletes
       * it, but the delete can fail). The page uses it to choose which invite, if any, to offer.
       */
      hasLogin: boolean
    }
  | { success: false; error: string }

const rehireSchema = z.object({
  employmentStartDate: z
    .string()
    .trim()
    .refine((value) => isValidIsoDate(value), 'Enter a real start date.'),
  status: z.enum(['Onboarding', 'Active']),
  jobTitle: z
    .string()
    .trim()
    .max(200, 'Job title must be 200 characters or fewer.')
    .optional()
    .transform((value) => (value ? value : undefined)),
})

type FormerEmployeeRow = {
  status: string
  employment_start_date: string | null
  employment_end_date: string | null
  job_title: string | null
  auth_user_id: string | null
  first_name: string
  last_name: string
  preferred_name: string | null
  date_of_birth: string | null
  email_address: string | null
}

/**
 * Bring a Former employee back. The record (and its email address, which must be unique) is
 * reused, so their history stays in one place instead of a second record being needed.
 *
 * What changes: the status (Onboarding or Active), a new start date, the old last working day
 * cleared and, if given, a new job title. What does not come back: their old system permissions.
 * Marking them as Former deleted their roles and their login, and access is granted fresh by
 * whoever manages users, so nobody gets back more than they need by accident.
 */
export async function rehireEmployee(employeeId: string, input: RehireEmployeeInput): Promise<RehireEmployeeResult> {
  const canEdit = await checkUserPermission('employees', 'edit')
  if (!canEdit) return { success: false, error: 'You do not have permission to perform this action.' }

  if (!z.string().uuid().safeParse(employeeId).success) {
    return { success: false, error: 'Employee not found.' }
  }

  const parsed = rehireSchema.safeParse(input)
  if (!parsed.success) {
    return { success: false, error: parsed.error.errors[0]?.message ?? 'Check the rehire details and try again.' }
  }
  const { employmentStartDate, status, jobTitle } = parsed.data

  const admin = createAdminClient()
  const { data: employee, error: employeeError } = await admin
    .from('employees')
    .select('status, employment_start_date, employment_end_date, job_title, auth_user_id, first_name, last_name, preferred_name, date_of_birth, email_address')
    .eq('employee_id', employeeId)
    .maybeSingle()

  if (employeeError) return { success: false, error: 'Failed to load employee.' }
  if (!employee) return { success: false, error: 'Employee not found.' }

  const before = employee as FormerEmployeeRow
  if (before.status !== 'Former') {
    return { success: false, error: 'Only a Former employee can be rehired. Refresh the page and try again.' }
  }

  // The new spell of employment starts after the old one ended, so the two never overlap in the
  // length of service, pay or holiday calculations.
  if (before.employment_end_date && employmentStartDate <= before.employment_end_date.slice(0, 10)) {
    return {
      success: false,
      error: `The new start date must be after their last working day of ${formatDate(before.employment_end_date)}.`,
    }
  }

  // Coming back through onboarding lets them answer the time-off question again, and saving that
  // answer replaces every 'agreed_at_hire' booking on the record (save_onboarding_time_off). The
  // bookings from their earlier spell are history, so they are relabelled as ordinary requests
  // first and can never be swept away by the new answer.
  if (status === 'Onboarding') {
    const { error: relabelError } = await admin
      .from('leave_requests')
      .update({ leave_origin: 'normal_request' })
      .eq('employee_id', employeeId)
      .eq('leave_origin', 'agreed_at_hire')
    if (relabelError) {
      console.error('[rehireEmployee] Failed to protect earlier time off:', {
        code: relabelError.code,
        message: relabelError.message,
      })
      return { success: false, error: 'Failed to rehire the employee. Please try again.' }
    }
  }

  const actor = await getCurrentUser()
  const now = new Date().toISOString()

  // The status filter means two managers rehiring at once cannot both succeed. The separation
  // fields are already clear for a Former employee (finalizeEmployeeSeparation clears them), and
  // are cleared again here so employees_separation_shift_policy_check can never refuse the update.
  const { data: updatedRows, error: updateError } = await admin
    .from('employees')
    .update({
      status,
      employment_start_date: employmentStartDate,
      employment_end_date: null,
      separation_shift_policy: null,
      separation_started_at: null,
      ...(jobTitle ? { job_title: jobTitle } : {}),
      updated_at: now,
    })
    .eq('employee_id', employeeId)
    .eq('status', 'Former')
    .select('employee_id')

  if (updateError) {
    console.error('[rehireEmployee] Failed to update the employee:', {
      code: updateError.code,
      message: updateError.message,
      details: updateError.details,
      hint: updateError.hint,
    })
    // employees_preferred_name_active_unique applies to Active staff only, so a clash can only
    // surface at the moment they come back as Active.
    if (updateError.code === '23505') {
      return {
        success: false,
        error: 'Someone working here now already goes by their preferred name. Rehire them as Onboarding, or change the preferred name first.',
      }
    }
    return { success: false, error: 'Failed to rehire the employee.' }
  }
  if (!updatedRows || updatedRows.length === 0) {
    return { success: false, error: 'This employee is no longer Former. Refresh the page and try again.' }
  }

  const noteText = [
    `Rehired as ${status} with a start date of ${formatDate(employmentStartDate)}.`,
    before.employment_end_date ? `Their previous employment ended on ${formatDate(before.employment_end_date)}.` : null,
    jobTitle && jobTitle !== before.job_title ? `Job title changed to ${jobTitle}.` : null,
    'Their previous system permissions were not restored.',
  ].filter(Boolean).join(' ')

  const { error: noteError } = await admin.from('employee_notes').insert({
    employee_id: employeeId,
    note_text: noteText,
    created_by_user_id: actor.user_id,
  })
  if (noteError) {
    console.error('[rehireEmployee] Failed to add the rehire note:', {
      code: noteError.code,
      message: noteError.message,
      details: noteError.details,
      hint: noteError.hint,
    })
  }

  // Their birthday came off the shared calendar when they left. Someone back on the rota goes
  // back on it; someone still onboarding goes on when they finish. Best-effort, as elsewhere.
  if (status === 'Active') {
    try {
      await syncBirthdayCalendarEvent({
        employee_id: employeeId,
        first_name: before.first_name,
        last_name: before.last_name,
        preferred_name: before.preferred_name,
        job_title: jobTitle ?? before.job_title,
        date_of_birth: before.date_of_birth,
        email_address: before.email_address,
      })
    } catch (calendarError) {
      console.error('[rehireEmployee] Failed to restore the birthday calendar event:', calendarError)
    }
  }

  await logAuditEvent({
    user_id: actor.user_id ?? undefined,
    user_email: actor.user_email ?? undefined,
    operation_type: 'status_change',
    resource_type: 'employee',
    resource_id: employeeId,
    operation_status: 'success',
    old_values: {
      status: before.status,
      employment_start_date: before.employment_start_date,
      employment_end_date: before.employment_end_date,
      job_title: before.job_title,
    },
    new_values: {
      status,
      employment_start_date: employmentStartDate,
      employment_end_date: null,
      job_title: jobTitle ?? before.job_title,
    },
    additional_info: { action: 'rehire', roles_restored: false },
  })

  revalidatePath('/employees')
  revalidatePath(`/employees/${employeeId}`)
  revalidatePath('/rota')

  return { success: true, status, hasLogin: Boolean(before.auth_user_id) }
}
