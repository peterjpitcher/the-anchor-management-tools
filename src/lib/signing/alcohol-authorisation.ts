import { formatDateDdMmmmYyyy, getTodayIsoDate } from '@/lib/dateUtils'
import { normalizePersonName } from '@/lib/names'
import { CONTRACT_LOGO_DATA_URI } from '@/lib/private-bookings/contract-logo'
import { createAdminClient } from '@/lib/supabase/admin'
import { deriveFullName, deriveInitials } from '@/lib/worker-agreement'
import { generateAlcoholAuthorisationHTML } from './documents/alcohol-sales-authorisation'

/**
 * Building the alcohol sales authorisation for one employee, and checking for one already out.
 * Not a server action: the DPS-only rule and the permission check are in the action that calls this.
 */

export interface AlcoholAuthorisationSource {
  html: string
  agreementDate: string
  /** Empty when the record has what the document prints (the name). */
  missing: string[]
}

export async function loadAlcoholAuthorisation(employeeId: string): Promise<AlcoholAuthorisationSource | null> {
  const { data, error } = await createAdminClient()
    .from('employees')
    .select('first_name, last_name')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) throw new Error(`Could not read the employee: ${error.message}`)
  if (!data) return null
  const record = data as { first_name: string | null; last_name: string | null }
  const firstName = normalizePersonName(record.first_name) || record.first_name
  const lastName = normalizePersonName(record.last_name) || record.last_name
  const agreementDate = getTodayIsoDate()
  const missing: string[] = []
  if (!firstName?.trim() || !lastName?.trim()) missing.push('full name')
  const html = generateAlcoholAuthorisationHTML({
    year: agreementDate.slice(0, 4),
    initials: deriveInitials(firstName, lastName),
    date: formatDateDdMmmmYyyy(agreementDate),
    workerName: deriveFullName(firstName, lastName),
    logoUrl: CONTRACT_LOGO_DATA_URI,
  })
  return { html, agreementDate, missing }
}

/**
 * Is an authorisation already live for this employee? One per worker: `outstanding` is one sent
 * and not yet signed, `signed` is one completed. A failed read throws, so "could not find out"
 * never reads as "none".
 */
export type LiveAlcoholAuthorisation = 'outstanding' | 'signed' | null

export async function findLiveAlcoholAuthorisation(employeeId: string): Promise<LiveAlcoholAuthorisation> {
  const { data, error } = await createAdminClient()
    .from('signing_documents')
    .select('status')
    .eq('subject_type', 'employee')
    .eq('subject_id', employeeId)
    .eq('kind', 'alcohol_sales_authorisation')
    .in('status', ['sent', 'part_signed', 'completed', 'superseded'])
  if (error) throw new Error(`Could not check for an existing alcohol sales authorisation: ${error.message}`)
  const statuses = ((data ?? []) as Array<{ status: string }>).map((row) => row.status)
  if (statuses.some((status) => status === 'completed' || status === 'superseded')) return 'signed'
  if (statuses.length > 0) return 'outstanding'
  return null
}
