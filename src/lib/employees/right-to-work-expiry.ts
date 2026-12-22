import { daysUntilExpiry, RIGHT_TO_WORK_WARNING_DAYS } from './right-to-work'
import { formatDate } from '@/lib/dateUtils'

/**
 * Whether someone's time-limited permission to work has ended or is about to, for the screens
 * (the employee page's alert and the roster badge). The business rule is that an approaching
 * expiry is flagged prominently; before this it only showed on the Right to Work tab.
 *
 * The date read is `follow_up_date`, where a share code or eVisa ends, as in the right to work
 * rule (right-to-work.ts). `document_expiry_date` is the passport's own expiry and does not end
 * anyone's right to work. "Expiring soon" opens at the first manager warning email (60 days), so
 * the screens and the emails agree.
 */
export const RIGHT_TO_WORK_EXPIRING_SOON_DAYS: number = RIGHT_TO_WORK_WARNING_DAYS[0]

export type RightToWorkExpiryFlag =
  | { state: 'expired'; date: string }
  | { state: 'expiring'; date: string; daysLeft: number }

function dateOnly(value: string | null | undefined): string | null {
  const text = (value ?? '').trim().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}

/**
 * The flag for a right to work record on `today` (a London date, YYYY-MM-DD), or null when there
 * is nothing to flag. Still valid on the end date itself; lapsed from the day after.
 */
export function rightToWorkExpiryFlag(
  record: { follow_up_date?: string | null } | null | undefined,
  today: string,
): RightToWorkExpiryFlag | null {
  const date = dateOnly(record?.follow_up_date)
  if (!date) return null
  const daysLeft = daysUntilExpiry(date, today)
  if (daysLeft < 0) return { state: 'expired', date }
  if (daysLeft <= RIGHT_TO_WORK_EXPIRING_SOON_DAYS) return { state: 'expiring', date, daysLeft }
  return null
}

/** The employee page's alert for a flag: its tone, title and sentence. */
export function rightToWorkExpiryAlert(flag: RightToWorkExpiryFlag): {
  tone: 'danger' | 'warning'
  title: string
  message: string
} {
  if (flag.state === 'expired') {
    return {
      tone: 'danger',
      title: 'Right to work expired',
      message: `Their permission to work ended on ${formatDate(flag.date)}. Record a new right to work check before they work again.`,
    }
  }
  const when = flag.daysLeft === 0 ? 'today' : flag.daysLeft === 1 ? 'tomorrow' : `in ${flag.daysLeft} days`
  return {
    tone: 'warning',
    title: 'Right to work expiring soon',
    message: `Their permission to work ends on ${formatDate(flag.date)} (${when}). Carry out a follow-up check before then.`,
  }
}

/** The short label the roster badge shows. */
export const RIGHT_TO_WORK_EXPIRY_BADGE_LABEL: Record<RightToWorkExpiryFlag['state'], string> = {
  expired: 'Right to work expired',
  expiring: 'Right to work expiring',
}
