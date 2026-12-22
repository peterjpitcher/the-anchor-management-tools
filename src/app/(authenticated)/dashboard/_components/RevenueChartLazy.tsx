'use client'

import dynamic from 'next/dynamic'
import type { ComponentProps } from 'react'
import type { RevenueChart } from '@/ds/composites/Chart'

type RevenueChartProps = ComponentProps<typeof RevenueChart>

/**
 * The dashboard's revenue chart, loaded on its own. Recharts is large and the chart sits below the
 * fold, so it stays out of the first paint. The placeholder keeps the chart's height so nothing
 * jumps when it arrives.
 */
export const RevenueChartLazy = dynamic<RevenueChartProps>(
  () => import('@/ds/composites/Chart').then((module) => module.RevenueChart),
  {
    ssr: false,
    loading: () => <div role="status" aria-label="Loading the revenue chart" className="h-40 w-full" />,
  },
)
