'use client'

import { useMemo, useState } from 'react'
import {
  Alert,
  Card,
  CardBody,
  CardHeader,
  Empty,
  Segmented,
  Stat,
  StatGrid,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/ds'
import { ChartTooltipRow, ComboChart, type ChartSeries, type ChartTooltipItem } from '@/ds/composites/Chart'
import type { YearOnYearData, YearOnYearYear, YearlyComparisonWindow } from '@/types/cashing-up'

type Mode = 'full' | 'same'
type View = 'total' | 'split'

const MODE_OPTIONS = [
  { id: 'full', label: 'Full years' },
  { id: 'same', label: 'Same dates each year' },
]
const VIEW_OPTIONS = [
  { id: 'total', label: 'Total' },
  { id: 'split', label: 'Food and drink' },
]

// Chart tokens, matching the Sales Mix card: sky for drinks, brand green for food, amber for other.
// "Unsplit" (takings with no food and drink split recorded) is deliberately neutral.
const COLOURS = {
  takings: 'var(--color-chart-1)',
  drinks: 'var(--color-chart-2)',
  food: 'var(--color-chart-1)',
  other: 'var(--color-chart-3)',
  unsplit: 'var(--color-border-strong)',
  machine: 'var(--color-chart-4)',
}

interface YearRow {
  label: string
  year: number
  takings: number
  drinks: number
  food: number
  other: number
  unsplit: number
  machineNet: number | null
  machineDuty: number | null
}

function formatCurrency(value: number): string {
  return `£${value.toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
}

function formatPreciseCurrency(value: number): string {
  return `£${value.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** Percentage change from `previous` to `current`, or null when there is nothing to compare with. */
function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous <= 0) return null
  return ((current - previous) / previous) * 100
}

function formatChange(change: number): string {
  return `${change > 0 ? '+' : ''}${change.toFixed(1)}%`
}

function windowOf(year: YearOnYearYear, mode: Mode): YearlyComparisonWindow {
  return mode === 'full' ? year.fullYear : year.sameDates
}

function machineOf(year: YearOnYearYear, mode: Mode) {
  return year.mgd ? (mode === 'full' ? year.mgd.fullYear : year.mgd.sameDates) : undefined
}

/** Food as a share of the split sales (drinks + food + other), or null when nothing was split. */
function foodShare(window: YearlyComparisonWindow): number | null {
  const split = window.drinks + window.food + window.other
  return split > 0 ? (window.food / split) * 100 : null
}

function splitTotal(window: YearlyComparisonWindow): number {
  return window.drinks + window.food + window.other
}

function deltaProps(change: number | null): { delta?: number; deltaLabel?: string } {
  return change === null ? {} : { delta: change, deltaLabel: formatChange(change) }
}

interface Props {
  data: YearOnYearData | null
  error?: string
}

export function YearOnYearCard({ data, error }: Props) {
  const [mode, setMode] = useState<Mode>('full')
  const [view, setView] = useState<View>('total')

  const rows = useMemo<YearRow[]>(() => {
    if (!data) return []
    return data.years.map((year) => {
      const window = windowOf(year, mode)
      const machine = machineOf(year, mode)
      return {
        year: year.year,
        label: mode === 'full' && year.year === data.currentYear ? `${year.year} to date` : String(year.year),
        takings: window.takings,
        drinks: window.drinks,
        food: window.food,
        other: window.other,
        unsplit: window.unsplit,
        machineNet: data.mgdVisible ? machine?.netTake ?? 0 : null,
        machineDuty: data.mgdVisible ? machine?.duty ?? 0 : null,
      }
    })
  }, [data, mode])

  const header = (
    <CardHeader
      title="Year on year"
      subtitle="Takings inc. VAT. Food and drink split recorded from September 2020. Machine take is dated by collection and is not in takings."
    />
  )

  if (error || !data) {
    return (
      <Card>
        {header}
        <CardBody>
          <Alert tone="danger">{error ?? 'Could not load the year on year figures. Try again.'}</Alert>
        </CardBody>
      </Card>
    )
  }

  if (data.years.length === 0) {
    return (
      <Card>
        {header}
        <CardBody>
          <Empty size="sm" title="No takings yet" description="No cash-ups have been recorded." />
        </CardBody>
      </Card>
    )
  }

  const mgdVisible = data.mgdVisible

  // KPI tiles: this year against last year on the same dates, whichever toggle is chosen.
  const current = data.years.find((year) => year.year === data.currentYear)
  const previous = data.years.find((year) => year.year === data.currentYear - 1)
  const currentWindow = current?.sameDates
  const previousWindow = previous?.sameDates
  const previousYearLabel = data.currentYear - 1

  const currentFood = currentWindow ? foodShare(currentWindow) : null
  const previousFood = previousWindow ? foodShare(previousWindow) : null
  const foodPoints = currentFood !== null && previousFood !== null ? currentFood - previousFood : null
  const currentMachine = current ? machineOf(current, 'same') : undefined
  const previousMachine = previous ? machineOf(previous, 'same') : undefined

  const hintFor = (previousValue: string | undefined): string | undefined =>
    previousValue === undefined ? undefined : `vs ${previousValue} same dates ${previousYearLabel}`

  // Chart.
  const series: ChartSeries[] =
    view === 'total'
      ? [{ key: 'takings', label: 'Takings', color: COLOURS.takings, format: formatPreciseCurrency }]
      : [
          { key: 'drinks', label: 'Drinks', color: COLOURS.drinks, stackId: 'sales', format: formatPreciseCurrency },
          { key: 'food', label: 'Food', color: COLOURS.food, stackId: 'sales', format: formatPreciseCurrency },
          { key: 'other', label: 'Other', color: COLOURS.other, stackId: 'sales', format: formatPreciseCurrency },
          { key: 'unsplit', label: 'No split recorded', color: COLOURS.unsplit, stackId: 'sales', format: formatPreciseCurrency },
        ]
  if (mgdVisible) {
    series.push({
      key: 'machineNet',
      label: 'Machine net take (not in takings)',
      type: 'line',
      axis: 'right',
      color: COLOURS.machine,
      format: formatPreciseCurrency,
    })
  }

  const renderTooltipBody = ({ row, items }: { row: YearRow; items: ChartTooltipItem[] }) => {
    const sales = items.filter((item) => item.key !== 'machineNet')
    return (
      <>
        {sales.map((item) => (
          <ChartTooltipRow key={item.key} color={item.color} label={item.label} value={item.formatted} />
        ))}
        <div className="border-t border-border pt-1">
          <ChartTooltipRow label="Total takings" value={formatPreciseCurrency(row.takings)} />
        </div>
        {mgdVisible && row.machineNet !== null && row.machineDuty !== null ? (
          <div className="space-y-1 border-t border-border pt-1">
            <ChartTooltipRow color={COLOURS.machine} label="Machine net take" value={formatPreciseCurrency(row.machineNet)} />
            <ChartTooltipRow label="Machine duty" value={formatPreciseCurrency(row.machineDuty)} />
          </div>
        ) : null}
      </>
    )
  }

  // Table: follows the Full years / Same dates toggle.
  const tableRows = data.years.map((year, index) => {
    const window = windowOf(year, mode)
    const before = index > 0 ? windowOf(data.years[index - 1], mode) : undefined
    const isPartYear = mode === 'full' && year.year === data.currentYear
    const change = isPartYear || !before ? null : percentChange(window.takings, before.takings)
    const split = splitTotal(window) !== 0
    return {
      year,
      window,
      isPartYear,
      change,
      split,
      machine: machineOf(year, mode),
    }
  })

  return (
    <Card>
      {header}
      <CardBody>
        <div className="space-y-4">
          <StatGrid columns={mgdVisible ? 4 : 3}>
            <Stat
              label={`Takings ${data.currentYear} to date`}
              value={currentWindow ? formatCurrency(currentWindow.takings) : '-'}
              {...deltaProps(currentWindow && previousWindow ? percentChange(currentWindow.takings, previousWindow.takings) : null)}
              hint={hintFor(previousWindow ? formatCurrency(previousWindow.takings) : undefined)}
            />
            <Stat
              label="Food share of sales"
              value={currentFood !== null ? `${currentFood.toFixed(1)}%` : '-'}
              {...(foodPoints !== null
                ? { delta: foodPoints, deltaLabel: `${foodPoints > 0 ? '+' : ''}${foodPoints.toFixed(1)} pts` }
                : {})}
              hint={hintFor(previousFood !== null ? `${previousFood.toFixed(1)}%` : undefined)}
            />
            <Stat
              label="Average daily takings"
              value={currentWindow ? formatCurrency(currentWindow.avgDaily) : '-'}
              {...deltaProps(currentWindow && previousWindow ? percentChange(currentWindow.avgDaily, previousWindow.avgDaily) : null)}
              hint={hintFor(previousWindow ? formatCurrency(previousWindow.avgDaily) : undefined)}
            />
            {mgdVisible ? (
              <Stat
                label="Machine net take (not in takings)"
                value={currentMachine ? formatCurrency(currentMachine.netTake) : '-'}
                {...deltaProps(currentMachine && previousMachine ? percentChange(currentMachine.netTake, previousMachine.netTake) : null)}
                hint={hintFor(previousMachine ? formatCurrency(previousMachine.netTake) : undefined)}
              />
            ) : null}
          </StatGrid>

          <div className="flex flex-wrap items-center gap-3">
            <Segmented
              aria-label="Years to compare"
              options={MODE_OPTIONS}
              value={mode}
              onChange={(id) => setMode(id as Mode)}
              size="sm"
            />
            <Segmented
              aria-label="Chart view"
              options={VIEW_OPTIONS}
              value={view}
              onChange={(id) => setView(id as View)}
              size="sm"
            />
          </div>

          <p className="text-xs text-text-muted">
            {mode === 'full'
              ? `Whole calendar years; ${data.currentYear} is the year to date.`
              : `1 January to ${data.lastSessionDate ? formatDayMonth(data.lastSessionDate) : 'the latest cash-up'} in every year.`}
          </p>

          <ComboChart
            data={rows}
            xKey="label"
            series={series}
            height={340}
            leftAxis={{ format: formatCurrency }}
            rightAxis={mgdVisible ? { format: formatCurrency } : undefined}
            barCategoryGap="26%"
            ariaLabel={
              view === 'total'
                ? 'Takings for each year'
                : 'Drinks, food and other sales for each year, with takings that have no split recorded'
            }
            renderTooltip={({ row, items }) => renderTooltipBody({ row, items })}
          />

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Year</TableHead>
                <TableHead align="right">Takings</TableHead>
                <TableHead align="right">Change on previous year</TableHead>
                <TableHead align="right">Drinks</TableHead>
                <TableHead align="right">Food</TableHead>
                {mgdVisible ? <TableHead align="right">Machine net take</TableHead> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {tableRows.map(({ year, window, isPartYear, change, split, machine }) => (
                <TableRow key={year.year}>
                  <TableCell>{isPartYear ? `${year.year} to date` : year.year}</TableCell>
                  <TableCell align="right">{formatCurrency(window.takings)}</TableCell>
                  <TableCell align="right">
                    {change !== null ? formatChange(change) : isPartYear ? 'Part year' : '-'}
                  </TableCell>
                  <TableCell align="right">{split ? formatCurrency(window.drinks) : '-'}</TableCell>
                  <TableCell align="right">{split ? formatCurrency(window.food) : '-'}</TableCell>
                  {mgdVisible ? (
                    <TableCell align="right">{machine ? formatCurrency(machine.netTake) : '-'}</TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardBody>
    </Card>
  )
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** "10 December" from yyyy-mm-dd, read as text so no time zone can move the day. */
function formatDayMonth(isoDate: string): string {
  const [, month, day] = isoDate.split('-').map(Number)
  return `${day} ${MONTH_NAMES[month - 1]}`
}
