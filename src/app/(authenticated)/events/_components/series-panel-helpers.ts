import { toast } from '@/ds'
import { formatDateInLondon } from '@/lib/dateUtils'

// Shared by the repeating events panel, its drawer and its dialogs.

/** "Thursday 24 December". The day name is derived from the date, never typed. */
export function formatSeriesDate(isoDate: string): string {
  return formatDateInLondon(`${isoDate}T12:00:00Z`, { weekday: 'long', day: 'numeric', month: 'long' })
}

export function showResult(result: { error?: string; data?: { warning?: string } }, success: string): boolean {
  if (result.error) {
    toast.error(result.error)
    return false
  }
  toast.success(success)
  if (result.data?.warning) toast.warning(result.data.warning)
  return true
}
