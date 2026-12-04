import { formatDateInLondon } from '@/lib/dateUtils'
import type { UploadListFilter, UploadListRow } from '@/lib/signing/uploads/types'

/** The tabs on the Documents to Sign list. `value` is the `?show=` query value. */
export const UPLOAD_LIST_FILTERS: ReadonlyArray<{
  value: string
  label: string
  empty: string
  filter: UploadListFilter
}> = [
  { value: 'drafts', label: 'Drafts', empty: 'There are no drafts. Start one with New Document.', filter: 'drafts' },
  { value: 'out', label: 'Out for Signing', empty: 'Nothing is out for signing.', filter: 'out' },
  { value: 'completed', label: 'Completed', empty: 'Nothing has been completed yet.', filter: 'completed' },
  { value: 'closed', label: 'Declined or Withdrawn', empty: 'Nothing has been declined or withdrawn.', filter: 'closed' },
]

function day(iso: string): string {
  return formatDateInLondon(iso, { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * The grey line under a document's title: its client, its version, when it last changed and,
 * while it is out for signing, when the link stops working.
 */
export function formatUploadRowSubtitle(row: UploadListRow): string {
  const parts: string[] = []
  if (row.vendorName) parts.push(`For ${row.vendorName}`)
  if (row.version > 1) parts.push(`Version ${row.version}`)
  parts.push(row.status === 'draft' ? `Last changed ${day(row.updatedAt)}` : `Updated ${day(row.updatedAt)}`)
  if (row.expiresAt && (row.status === 'waiting' || row.status === 'part_signed')) {
    parts.push(`Link works until ${day(row.expiresAt)}`)
  }
  return parts.join('. ')
}
