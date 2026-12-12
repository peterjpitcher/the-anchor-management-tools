import { Alert, Card, CardBody, CardHeader, Empty, ProgressBar } from '@/ds'
import { BarChart } from '@/ds/composites/Chart'
import type { TillAgainstTarget, TillChartPoint, TillPerformanceView } from '@/lib/till/performance'
import {
  formatPence,
  hoursWords,
  progressPercent,
  syncedAtWords,
  tabologyWords,
  targetWords,
  tradingDateWords,
} from '@/lib/till/performance-words'

/** Shown instead of every figure when the till cannot be read, so a fault never looks like a quiet day. */
export const TILL_UNREACHABLE_MESSAGE = 'The till could not be reached. Figures are not shown.'

export function PerformanceError(): React.JSX.Element {
  return (
    <Alert tone="danger" title="No figures">
      {TILL_UNREACHABLE_MESSAGE} Try again in a minute, and tell a manager if it keeps happening.
    </Alert>
  )
}

/** The till sends pence; the chart's currency formats read pounds. */
function TakingsChart({ points, label }: { points: TillChartPoint[]; label: string }): React.JSX.Element {
  if (points.length === 0) return <Empty size="sm" title="No takings to chart yet" />
  return (
    <BarChart
      data={points.map((point) => ({ label: point.label, value: point.value / 100 }))}
      formatType="shorthandCurrency"
      seriesLabel="Takings"
      ariaLabel={label}
      height={200}
    />
  )
}

function Headline({ amount, label }: { amount: number; label: string }): React.JSX.Element {
  return (
    <div>
      <p className="text-xs text-text-muted">{label}</p>
      <p className="text-3xl font-semibold text-text-strong tabular-nums">{formatPence(amount)}</p>
    </div>
  )
}

function AgainstTarget({ figures, label }: { figures: TillAgainstTarget; label: string }): React.JSX.Element {
  const percent = progressPercent(figures)
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-text">{targetWords(figures)}</p>
      {percent !== null && (
        <div className="flex items-center gap-3">
          <ProgressBar value={percent} size="md" tone={percent >= 100 ? 'success' : 'primary'} label={label} className="flex-1" />
          <span className="text-sm text-text-muted tabular-nums">{percent}%</span>
        </div>
      )}
    </div>
  )
}

function TargetCard({
  title,
  subtitle,
  figures,
  points,
  chartLabel,
  extra,
}: {
  title: string
  subtitle?: string
  figures: TillAgainstTarget
  points: TillChartPoint[]
  chartLabel: string
  extra?: React.ReactNode
}): React.JSX.Element {
  return (
    <Card>
      <CardHeader title={title} subtitle={subtitle} />
      <CardBody className="flex flex-col gap-4">
        <Headline amount={figures.takings} label="Taken" />
        <AgainstTarget figures={figures} label={`${title} against target`} />
        {extra}
        <TakingsChart points={points} label={chartLabel} />
      </CardBody>
    </Card>
  )
}

function TotalCard({ title, total, points, chartLabel }: { title: string; total: number; points: TillChartPoint[]; chartLabel: string }): React.JSX.Element {
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody className="flex flex-col gap-4">
        <Headline amount={total} label="Taken" />
        <TakingsChart points={points} label={chartLabel} />
      </CardBody>
    </Card>
  )
}

/**
 * The till's figures, phone first: one column, then two on wider screens. Takings are money taken
 * less refunds; an unpaid tab counts once it is paid.
 */
export function PerformanceView({ view }: { view: TillPerformanceView }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      {view.rehearsal && (
        <Alert tone="warning" title="Rehearsal">
          Rehearsal figures from the new till: not real sales.
        </Alert>
      )}
      {view.practiceTargets && (
        <Alert tone="info" size="sm" role="status">
          Practice opening hours and targets.
        </Alert>
      )}
      {view.tabology && (
        <Alert tone="info" size="sm" role="status">
          {tabologyWords(view.tabology)}
        </Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <TargetCard
          title="Today's takings"
          subtitle={tradingDateWords(view.today)}
          figures={view.todayFigures}
          points={view.byHour}
          chartLabel="Today's takings by hour"
          extra={<p className="text-sm text-text-muted">{hoursWords(view.hours)}</p>}
        />
        <TargetCard
          title="Week to date"
          subtitle="From Monday"
          figures={view.weekToDate}
          points={view.weekToDate.points}
          chartLabel="Week to date by day"
        />
        <TargetCard
          title="Month to date"
          figures={view.monthToDate}
          points={view.monthToDate.points}
          chartLabel="Month to date by week"
        />
        <TotalCard title="Past 7 days" total={view.past7.total} points={view.past7.points} chartLabel="Past 7 days by day" />
        <TotalCard title="Past 30 days" total={view.past30.total} points={view.past30.points} chartLabel="Past 30 days by week" />
      </div>

      <p className="text-xs text-text-muted">
        Takings are money taken less refunds. An unpaid tab counts once it is paid.
        {view.targetsSyncedAt && (
          <>
            {' '}Opening hours and targets last copied {syncedAtWords(view.targetsSyncedAt)}
            {view.targetsHandLoaded ? ' (loaded by hand).' : '.'}
          </>
        )}
      </p>
    </div>
  )
}
