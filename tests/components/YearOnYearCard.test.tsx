import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/cashing-up/insights',
}))

import { YearOnYearCard } from '@/app/(authenticated)/cashing-up/insights/_components/YearOnYearCard'
import type { YearOnYearData, YearlyComparisonWindow } from '@/types/cashing-up'

function win(takings: number, drinks: number, food: number, sessionDays: number, end: string): YearlyComparisonWindow {
  return {
    takings, drinks, food, other: 0, unsplit: Math.max(0, takings - drinks - food), sessionDays,
    avgDaily: sessionDays ? takings / sessionDays : 0, periodStart: '2026-01-01', periodEnd: end,
  }
}

function data(mgdVisible: boolean): YearOnYearData {
  return {
    currentYear: 2026,
    lastSessionDate: '2026-03-02',
    mgdVisible,
    years: [
      {
        year: 2025,
        fullYear: win(1200, 800, 200, 100, '2025-12-31'),
        sameDates: win(300, 200, 50, 30, '2025-03-02'),
        ...(mgdVisible ? { mgd: { fullYear: { netTake: 500, duty: 100 }, sameDates: { netTake: 120, duty: 24 } } } : {}),
      },
      {
        year: 2026,
        fullYear: win(450, 250, 150, 40, '2026-12-31'),
        sameDates: win(450, 250, 150, 40, '2026-03-02'),
        ...(mgdVisible ? { mgd: { fullYear: { netTake: 90, duty: 18 }, sameDates: { netTake: 90, duty: 18 } } } : {}),
      },
    ],
  }
}

describe('YearOnYearCard', () => {
  it('shows full years by default, with the current year marked to date, then same dates on toggle', () => {
    render(<YearOnYearCard data={data(false)} />)

    expect(screen.getByRole('heading', { name: 'Year on year' })).toBeInTheDocument()
    expect(screen.getByText(/Takings inc\. VAT/)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Full years', checked: true })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Total', checked: true })).toBeInTheDocument()
    // Table, full-year mode: 2025 full year, 2026 part year.
    expect(screen.getByText('2026 to date')).toBeInTheDocument()
    expect(screen.getByText('£1,200')).toBeInTheDocument()
    expect(screen.getByText('Part year')).toBeInTheDocument()
    expect(screen.getByRole('figure', { name: 'Takings for each year' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'Same dates each year' }))

    expect(screen.queryByText('2026 to date')).not.toBeInTheDocument()
    expect(screen.queryByText('£1,200')).not.toBeInTheDocument()
    expect(screen.getAllByText('+50.0%').length).toBeGreaterThan(0)
    expect(screen.getByText(/1 January to 2 March in every year/)).toBeInTheDocument()
  })

  it('switches the chart to the food and drink view', () => {
    render(<YearOnYearCard data={data(false)} />)

    fireEvent.click(screen.getByRole('radio', { name: 'Food and drink' }))

    expect(screen.getByRole('radio', { name: 'Food and drink', checked: true })).toBeInTheDocument()
    expect(
      screen.getByRole('figure', { name: 'Drinks, food and other sales for each year, with takings that have no split recorded' }),
    ).toBeInTheDocument()
  })

  it('shows the KPI tiles for this year against last year on the same dates', () => {
    render(<YearOnYearCard data={data(false)} />)

    expect(screen.getByText('Takings 2026 to date')).toBeInTheDocument()
    expect(screen.getByText('vs £300 same dates 2025')).toBeInTheDocument()
    expect(screen.getByText('Food share of sales')).toBeInTheDocument()
    expect(screen.getByText('Average daily takings')).toBeInTheDocument()
  })

  it('shows machine figures only when they are visible', () => {
    const { unmount } = render(<YearOnYearCard data={data(false)} />)
    expect(screen.queryByText(/Machine net take/)).not.toBeInTheDocument()
    unmount()

    render(<YearOnYearCard data={data(true)} />)
    expect(screen.getAllByText(/Machine net take/).length).toBeGreaterThan(0)
    expect(screen.getByText('£500')).toBeInTheDocument()
  })

  it('shows a failure as a failure and an empty history as empty', () => {
    const { unmount } = render(<YearOnYearCard data={null} error="Failed to load year on year data" />)
    expect(screen.getByText('Failed to load year on year data')).toBeInTheDocument()
    unmount()

    render(<YearOnYearCard data={{ years: [], lastSessionDate: null, currentYear: 2026, mgdVisible: false }} />)
    expect(screen.getByText('No takings yet')).toBeInTheDocument()
  })
})
