'use server'

import { createClient } from '@/lib/supabase/server'
import { checkUserPermission } from '@/app/actions/rbac'
import { z } from 'zod'

const getEmployeeHistorySchema = z.object({
  employeeId: z.string().uuid(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  limit: z.number().int().positive().max(500).optional(),
})

export interface EmployeeChangeRecord {
  change_date: string
  changed_by: string
  operation_type: string
  fields_changed: string[]
  summary: string
}

/**
 * Recent changes to one employee record, newest first: by default the last 30 days. `limit`
 * caps the rows read (the profile's Recent Changes panel asks for five).
 */
export async function getEmployeeChangesSummary(
  employeeId: string,
  startDate?: string,
  endDate?: string,
  limit?: number,
): Promise<{ success?: true; data?: EmployeeChangeRecord[]; error?: string }> {
  try {
    if (!(await checkUserPermission('employees', 'view'))) {
      return { error: 'Insufficient permissions to view employee history' }
    }

    const validation = getEmployeeHistorySchema.safeParse({ employeeId, startDate, endDate, limit })
    if (!validation.success) {
      return { error: 'Invalid parameters' }
    }

    const supabase = await createClient()
    let query = supabase.rpc('get_employee_changes_summary', {
      p_employee_id: employeeId,
      p_start_date: startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      p_end_date: endDate || new Date().toISOString()
    })
    // The function returns its rows newest first, so a limit keeps the most recent ones.
    if (limit) query = query.limit(limit)

    const { data, error } = await query

    if (error) {
      console.error('Error fetching employee changes:', error)
      return { error: 'Failed to fetch employee changes' }
    }

    return { success: true, data: (data ?? []) as EmployeeChangeRecord[] }
  } catch (error) {
    console.error('Unexpected error:', error)
    return { error: 'An unexpected error occurred' }
  }
}
