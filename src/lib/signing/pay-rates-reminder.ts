import { eachIsoDateInRange, toLocalIsoDate } from '@/lib/dateUtils'
import { getAppUrl } from '@/lib/env'
import { getErrorMessage } from '@/lib/errors'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildPayRatesReminderEmail } from './staff-notice-emails'
import { noticeFailure, sendManagerNotice } from './staff-notices'

/**
 * The April pay rates reminder (owner decision 6, 12 December 2026). From 1 March, once a week,
 * until an hourly rate starting on 1 April of that year has been entered for every active age
 * band, the manager mailbox is asked to enter the new rates. It stops once they are in, and after
 * 1 April has passed. London dates throughout. Not a server action.
 *
 * "Entered" means every active band has a rate row with effective_from on 1 April: a band whose
 * rate does not change still needs its row, or the reminder keeps coming and names that band.
 * Weekly is by the key `pay-rates-reminder:<year>:<week since 1 March>`, so a second run the same
 * week sends nothing, and a failed send gives the claim back so the next run tries again.
 */

export interface PayRatesReminderRun {
  londonDate: string
  /** False outside 1 March to 1 April (London). */
  inWindow: boolean
  /** Active bands with no rate starting on 1 April of this year. */
  missingBands: string[]
  sent: boolean
}

export async function runPayRatesReminder(options: { now?: Date } = {}): Promise<PayRatesReminderRun> {
  const today = toLocalIsoDate(options.now ?? new Date())
  const year = Number(today.slice(0, 4))
  const start = `${year}-03-01`
  const deadline = `${year}-04-01`
  const run: PayRatesReminderRun = { londonDate: today, inWindow: today >= start && today <= deadline, missingBands: [], sent: false }
  if (!run.inWindow) return run

  const admin = createAdminClient()
  const bandsResult = await admin.from('pay_age_bands').select('id, label').eq('is_active', true).order('sort_order', { ascending: true })
  if (bandsResult.error) throw new Error(`Could not read the pay age bands: ${bandsResult.error.message}`)
  const bands = (bandsResult.data ?? []) as Array<{ id: string; label: string }>
  if (bands.length === 0) return run
  const ratesResult = await admin
    .from('pay_band_rates')
    .select('band_id')
    .eq('effective_from', deadline)
    .in('band_id', bands.map((band) => band.id))
  if (ratesResult.error) throw new Error(`Could not read the pay band rates: ${getErrorMessage(ratesResult.error)}`)
  const entered = new Set(((ratesResult.data ?? []) as Array<{ band_id: string }>).map((row) => row.band_id))
  run.missingBands = bands.filter((band) => !entered.has(band.id)).map((band) => band.label)
  if (run.missingBands.length === 0) return run

  const daysSinceStart = eachIsoDateInRange(start, today).length - 1
  const week = Math.floor(daysSinceStart / 7)
  const daysToGo = eachIsoDateInRange(today, deadline).length - 1
  const outcome = await sendManagerNotice({
    email: buildPayRatesReminderEmail({
      year,
      payRatesUrl: `${getAppUrl()}/settings/pay-bands`,
      daysToGo,
      missingBands: run.missingBands,
    }),
    onceKey: `pay-rates-reminder:${year}:${week}`,
    ttlHours: 24 * 8,
    metadata: { year, week },
  })
  run.sent = outcome.sent
  const failure = noticeFailure(outcome)
  if (failure) throw new Error(`The pay rates reminder was not sent: ${failure}`)
  return run
}
