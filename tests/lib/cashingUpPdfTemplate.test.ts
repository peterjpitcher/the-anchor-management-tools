import { describe, expect, it } from 'vitest'
import { generateWeeklyCashupHTML, type WeeklyReportRow } from '@/lib/cashing-up-pdf-template'

describe('generateWeeklyCashupHTML', () => {
  it('renders weekly totals for accounting and target delivery columns', () => {
    const weekData: WeeklyReportRow[] = [
      {
        date: '2026-05-23',
        status: 'submitted',
        notes: null,
        cash_expected: 168.1,
        cash_actual: 154.2,
        card_expected: 1674.23,
        card_actual: 1674.23,
        stripe_actual: 0,
        total_expected: 1842.33,
        total_actual: 1828.43,
        total_variance: -13.9,
        daily_target: 1400,
        accumulated_target: 1400,
        accumulated_revenue: 1828.43,
        cash_counts: [],
      },
      {
        date: '2026-05-24',
        status: 'submitted',
        notes: null,
        cash_expected: 110,
        cash_actual: 100,
        card_expected: 0,
        card_actual: 0,
        stripe_actual: 0,
        total_expected: 110,
        total_actual: 100,
        total_variance: -10,
        daily_target: 800,
        accumulated_target: 2200,
        accumulated_revenue: 1928.43,
        cash_counts: [],
      },
    ]

    const html = generateWeeklyCashupHTML({
      weekData,
      siteName: 'The Anchor',
      weekStartDate: '2026-05-18',
    })

    expect(html).toContain('WEEKLY TOTALS')
    expect(html).toContain('£278.10')
    expect(html).toContain('£254.20')
    expect(html).toContain('£1,952.33')
    expect(html).toContain('£1,928.43')
    expect(html).toContain('£-23.90')
    expect(html).toContain('£2,200.00')
    expect(html).toContain('88%')
  })

  it('renders without fetching anything, so the PDF never waits on the network', () => {
    // The sheet used to load the Tailwind CDN while Chromium rendered it.
    const html = generateWeeklyCashupHTML({ weekData: [], siteName: 'The Anchor', weekStartDate: '2026-05-18' })

    expect(html).not.toContain('<script')
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).toContain('.text-fine { font-size: 9px; }')
  })

  it('escapes notes and the site name, and says cashing up rather than Z report', () => {
    const html = generateWeeklyCashupHTML({
      weekData: [{
        date: '2026-05-18', status: 'approved', notes: '<img src=x onerror=alert(1)> & "quoted"',
        cash_expected: 0, cash_actual: 0, card_expected: 0, card_actual: 0, stripe_actual: 0,
        total_expected: 0, total_actual: 0, total_variance: 0, daily_target: 0,
        accumulated_target: 0, accumulated_revenue: 0, cash_counts: [],
      }],
      siteName: '<script>x</script>',
      weekStartDate: '2026-05-18',
    })

    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;')
    expect(html).not.toContain('<script>x</script>')
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(html).not.toMatch(/Z Report/i)
    expect(html).toContain('Till Cashing Up Total')
  })
})
