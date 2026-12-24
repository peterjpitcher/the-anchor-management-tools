import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { getTillPerformance, type TillAgainstTarget, type TillPerformanceView } from '@/lib/till/performance'

/**
 * The takings tool (Peter, 15 December 2026): sales totals from the till for his iPhone widget.
 * Offered on the full agent bridge and, alone, at /api/mcp/takings, whose key (`read:takings`)
 * opens nothing else. Reads only; the till works every figure out and nothing is rebuilt here.
 */

interface PeriodTakings {
  takingsPence: number
  targetPence: number | null
  /** Target less takings: above 0 still to take. Null with no target. */
  toGoPence: number | null
  /** Whole percent of the target taken. Null with no target. */
  percentOfTarget: number | null
  /** Days in the period with no target set, which the target leaves out. */
  daysWithoutTarget: number
}

interface TakingsSummary {
  /** The till's trading date, YYYY-MM-DD. It can be yesterday's date shortly after midnight. */
  tradingDate: string
  today: PeriodTakings
  /** Monday to the trading date. */
  weekToDate: PeriodTakings
  /** The 1st of the month to the trading date. */
  monthToDate: PeriodTakings
  /** The trading date and the 29 days before it. */
  last30Days: { takingsPence: number }
  /** One entry a day, oldest first, the trading date last. */
  last7Days: { label: string; takingsPence: number }[]
  /**
   * Today by the hour (Peter, 24 December 2026), in trading order: the opening hours, widened to
   * any hour with takings outside them. The label is the hour it starts, `HH:00`. Hours still to
   * come are 0.
   */
  todayByHour: { label: string; takingsPence: number }[]
  openingHours: TillPerformanceView['hours']
  /** True while the till is in rehearsal: today's sales are tests, not real ones. */
  rehearsal: boolean
  /** True when the targets are practice figures, not the ones set in this app. */
  practiceTargets: boolean
  /** The dates whose takings include the old till's history, or null. */
  oldTillHistory: { from: string; to: string } | null
}

const period = (figures: TillAgainstTarget): PeriodTakings => ({
  takingsPence: figures.takings,
  targetPence: figures.target,
  toGoPence: figures.toGo,
  percentOfTarget: figures.percent,
  daysWithoutTarget: figures.daysWithoutTarget,
})

function summariseTakings(view: TillPerformanceView): TakingsSummary {
  return {
    tradingDate: view.today,
    today: period(view.todayFigures),
    weekToDate: period(view.weekToDate),
    monthToDate: period(view.monthToDate),
    last30Days: { takingsPence: view.past30.total },
    last7Days: view.past7.points.map((point) => ({ label: point.label, takingsPence: point.value })),
    todayByHour: view.byHour.map((point) => ({ label: point.label, takingsPence: point.value })),
    openingHours: view.hours,
    rehearsal: view.rehearsal,
    practiceTargets: view.practiceTargets,
    oldTillHistory: view.tabology ?? null,
  }
}

async function readTakings(): Promise<CallToolResult> {
  const result = await getTillPerformance()
  if (!result.ok) {
    // An error, never zeros: a fault must not look like a quiet day. The cause is already logged.
    return { content: [{ type: 'text', text: JSON.stringify({ error: 'The till takings could not be read' }) }], isError: true }
  }
  return { content: [{ type: 'text', text: JSON.stringify(summariseTakings(result.view)) }] }
}

/** Adds the tool to a server. Marked read only: an iPhone widget may only load from such a tool. */
export function registerTakingsTool(server: McpServer): void {
  server.registerTool(
    'get_takings',
    {
      title: 'Read takings against target',
      description:
        "The pub's takings from the till, in pence: today, this week, this month (each against its target) and the last 30 days, with a total for each of the last 7 days and for each hour of today. Takings are payments less refunds. Read only.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    readTakings,
  )
}

export function buildTakingsServer(): McpServer {
  const server = new McpServer(
    { name: 'anchor-takings', version: '1.0.0' },
    { instructions: 'Sales totals for The Anchor, read from the till. Amounts are whole pence. Read only.' },
  )
  registerTakingsTool(server)
  return server
}
