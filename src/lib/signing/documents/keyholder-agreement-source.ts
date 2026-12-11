import { formatDateDdMmmmYyyy, getTodayIsoDate } from '@/lib/dateUtils'
import { normalizePersonName } from '@/lib/names'
import { CONTRACT_LOGO_DATA_URI } from '@/lib/private-bookings/contract-logo'
import { createAdminClient } from '@/lib/supabase/admin'
import { computeAgeAt, deriveFullName, deriveInitials } from '@/lib/worker-agreement'
import { generateKeyholderAgreementHTML } from './keyholder-agreement'

/**
 * Builds the keyholder agreement for one employee from their record as it stands now. The
 * caller has already checked who is asking; this reads with the service role.
 */

export interface KeyholderAgreementSource {
  html: string
  age: number | null
  agreementDate: string
  /**
   * Details the document prints that we do not hold. Sending is refused until they are on the
   * record, so a signed agreement never has a blank where a detail should be. Only what this
   * document prints (and the date of birth, to confirm they are 18) is listed: not the pay or
   * start date the worker agreement needs.
   */
  missing: string[]
}

export async function loadKeyholderAgreement(
  employeeId: string,
  options: { issuer: { name: string } }
): Promise<KeyholderAgreementSource | null> {
  const { data, error } = await createAdminClient()
    .from('employees')
    .select('first_name, last_name, address, post_code, date_of_birth')
    .eq('employee_id', employeeId)
    .maybeSingle()
  if (error) throw new Error(`Could not read the employee: ${error.message}`)
  if (!data) return null
  const record = data as {
    first_name: string | null
    last_name: string | null
    address: string | null
    post_code: string | null
    date_of_birth: string | null
  }

  const firstName = normalizePersonName(record.first_name) || record.first_name
  const lastName = normalizePersonName(record.last_name) || record.last_name
  const agreementDate = getTodayIsoDate()

  const missing: string[] = []
  if (!firstName?.trim() || !lastName?.trim()) missing.push('full name')
  if (!record.address?.trim() || !record.post_code?.trim()) missing.push('home address and post code')
  if (!record.date_of_birth) missing.push('date of birth')

  const html = generateKeyholderAgreementHTML({
    year: agreementDate.slice(0, 4),
    initials: deriveInitials(firstName, lastName),
    agreementDate: formatDateDdMmmmYyyy(agreementDate),
    workerName: deriveFullName(firstName, lastName),
    workerAddress: [record.address, record.post_code]
      .map((part) => (part ?? '').trim())
      .filter(Boolean)
      .join(', '),
    managerName: options.issuer.name,
    logoUrl: CONTRACT_LOGO_DATA_URI,
  })

  return {
    html,
    age: computeAgeAt(record.date_of_birth, agreementDate),
    agreementDate,
    missing,
  }
}
