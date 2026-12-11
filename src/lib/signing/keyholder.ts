import { createAdminClient } from '@/lib/supabase/admin'

/** Shown when the keyholder tick or a send is refused for a worker under 18. */
export const KEYHOLDER_UNDER_18_MESSAGE = 'Keyholders must be 18 or over.'

/**
 * Is a keyholder agreement already live for this employee?
 *
 * `outstanding` is one sent and not yet fully signed; `signed` is one completed (or since
 * replaced by a later completed one, which is `superseded`). Declined, voided and expired
 * requests are not live, so a fresh one can go out after them. Read before sending, because
 * createSigningRequest voids any open request in the same series.
 *
 * A failed read throws: "could not find out" must never read as "nothing is live", or a
 * second agreement would be sent on top of one already out.
 */
export type LiveKeyholderAgreement = 'outstanding' | 'signed' | null

export async function findLiveKeyholderAgreement(employeeId: string): Promise<LiveKeyholderAgreement> {
  const { data, error } = await createAdminClient()
    .from('signing_documents')
    .select('status')
    .eq('subject_type', 'employee')
    .eq('subject_id', employeeId)
    .eq('kind', 'keyholder_agreement')
    .in('status', ['sent', 'part_signed', 'completed', 'superseded'])
  if (error) throw new Error(`Could not check for an existing keyholder agreement: ${error.message}`)
  const statuses = ((data ?? []) as Array<{ status: string }>).map((row) => row.status)
  if (statuses.some((status) => status === 'completed' || status === 'superseded')) return 'signed'
  if (statuses.length > 0) return 'outstanding'
  return null
}
