/**
 * Targets and daily takings for the rota screens, fed from the new app once cashing up has moved
 * (SW-21). A figure from the feed is marked as such, and a missing one is shown as missing, never
 * as nought and never filled from this app's own stale copy.
 */
import type { RotaDaySummaryTotal } from '@/lib/rota/summary'
import { callNewApp } from './newAppClient'
import { newAppFiguresOn } from './switches'

type DayTarget = Pick<RotaDaySummaryTotal, 'salesTarget' | 'salesTargetSource' | 'salesTargetReason'>

type FeedDay = { date: string; targetPence: number | null; takingsPence: number | null }

async function loadFeed(days: string[]): Promise<Map<string, FeedDay>> {
  const sorted = [...days].sort()
  const query = new URLSearchParams({ from: sorted[0], to: sorted[sorted.length - 1] })
  const data = await callNewApp(`/api/v1/internal/rota-figures?${query}`) as { days?: FeedDay[] }
  if (!Array.isArray(data?.days)) throw new Error('The new app sent no figures')
  return new Map(data.days.map((day) => [day.date, day]))
}

const pounds = (pence: unknown): number | null =>
  typeof pence === 'number' && Number.isInteger(pence) ? pence / 100 : null

export async function withNewAppFigures<T extends Record<string, DayTarget>>(days: string[], own: T): Promise<T> {
  if (!newAppFiguresOn() || days.length === 0) return own

  let feed = new Map<string, FeedDay>()
  try {
    feed = await loadFeed(days)
  } catch (error) {
    console.error('[handover] Could not read figures from the new app', error instanceof Error ? error.message : error)
  }

  return Object.fromEntries(days.map((date): [string, DayTarget] => {
    const takings = pounds(feed.get(date)?.takingsPence)
    const target = pounds(feed.get(date)?.targetPence)
    if (takings !== null) return [date, { salesTarget: takings, salesTargetSource: 'newAppActual', salesTargetReason: null }]
    if (target !== null) return [date, { salesTarget: target, salesTargetSource: 'newApp', salesTargetReason: null }]
    return [date, { salesTarget: null, salesTargetSource: 'missing', salesTargetReason: null }]
  })) as T
}
