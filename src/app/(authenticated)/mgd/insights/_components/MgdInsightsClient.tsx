'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Card, CardBody, CardHeader, Empty, PageLayout, Segmented, Stat, StatGrid } from '@/ds'
import { BarChart } from '@/ds/composites/Chart'
import type { MgdInsightsData, MgdGranularity } from '@/app/actions/mgd'
import { getMgdQuarter } from '@/lib/mgd/quarterMapping'
import { MGD_INSIGHTS_LAYOUT } from '../../_shared/nav'

const PERIOD_OPTIONS: Array<{ id: MgdGranularity; label: string }> = [
  { id: 'quarterly', label: 'Quarterly' },
  { id: 'annually', label: 'Annually' },
  { id: 'all', label: 'All Time' },
]

function formatCurrency(value: number): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(value)
}

interface MgdInsightsClientProps {
  initialData: MgdInsightsData
}

export function MgdInsightsClient({ initialData }: MgdInsightsClientProps): React.ReactElement {
  const router = useRouter()
  const [granularity, setGranularity] = useState<MgdGranularity>('quarterly')
  const bars = initialData.barsByGranularity[granularity] ?? initialData.bars
  const totals = initialData.totals
  // Quarterly bars are MGD quarters, each a real return, so a click opens that return. A yearly bar
  // spans parts of several returns, which the collections page cannot show, so it is not a link.
  const barsAreReturns = granularity !== 'annually'

  function handlePeriodChange(key: string): void {
    setGranularity(key as MgdGranularity)
  }

  function handleBarClick(index: number): void {
    const bar = bars[index]
    if (!bar || !barsAreReturns) return
    const [y, m] = bar.periodStart.split('-').map(Number)
    const quarter = getMgdQuarter(new Date(y, m - 1, 1))
    router.push(`/mgd?from=${quarter.periodStart}&to=${quarter.periodEnd}`)
  }

  const chartData = bars.map((bar) => ({
    label: bar.label,
    value: bar.netTake,
  }))

  return (
    <PageLayout
      {...MGD_INSIGHTS_LAYOUT}
      headerActions={
        <Segmented
          options={PERIOD_OPTIONS}
          value={granularity}
          onChange={handlePeriodChange}
          size="sm"
          aria-label="Period"
        />
      }
    >
      <StatGrid columns={3}>
        <Stat
          label="Total Net Takings"
          value={formatCurrency(totals.totalNetTake)}
        />
        <Stat
          label="Total MGD Due (20%)"
          value={formatCurrency(totals.totalMgd)}
        />
        <Stat
          label="Total VAT on Supplier"
          value={formatCurrency(totals.totalVatOnSupplier)}
        />
      </StatGrid>

      <Card>
        <CardHeader title="Net Takings Over Time" />
        <CardBody>
          {chartData.length > 0 ? (
            <BarChart
              data={chartData}
              height={300}
              color="var(--color-chart-1)"
              formatType="shorthandCurrency"
              onBarClick={barsAreReturns ? handleBarClick : undefined}
              seriesLabel="Net takings"
              ariaLabel="Net takings over time"
            />
          ) : (
            <Empty size="sm" title="No collections for this period" description="No machine game collections were recorded in this period." />
          )}
        </CardBody>
      </Card>
    </PageLayout>
  )
}
