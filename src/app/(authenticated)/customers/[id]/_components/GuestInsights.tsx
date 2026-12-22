import { Card, CardBody, CardHeader, Empty, ProgressBar, Section, Stat, StatGrid, SubHeading } from '@/ds'
import { formatCurrency, formatDateForMetric } from '../_lib/format'
import type { BookingInsights, CategoryPreference } from '../_lib/types'

interface GuestInsightsProps {
  insights: BookingInsights
  categoryPreferences: CategoryPreference[]
  /** Set when only the most recent bookings of each type were loaded. */
  partialNote: string | null
}

/** Guest Profile Insights: worked out on the server from the bookings the page loaded. */
export function GuestInsights({ insights, categoryPreferences, partialNote }: GuestInsightsProps): React.JSX.Element {
  const topPreferences = categoryPreferences.slice(0, 6)
  const maxAttendance = Math.max(...topPreferences.map((preference) => preference.timesAttended), 1)
  const pair = (value: [string, number] | null) => (value ? `${value[0]} (${value[1]})` : 'N/A')

  return (
    <Section
      title="Guest Profile Insights"
      description={
        partialNote ??
        'Booking patterns and preferences pulled from event, table, private, and parking data'
      }
    >
      <div className="space-y-6">
        <StatGrid columns={4}>
          <Stat label="Total bookings" value={insights.totalBookings} />
          <Stat label="Upcoming bookings" value={insights.upcomingCount} />
          <Stat
            label="Average party size"
            value={insights.averagePartySize != null ? insights.averagePartySize.toFixed(1) : 'N/A'}
          />
          <Stat
            label="Private booking value"
            value={insights.totalPrivateValue > 0 ? formatCurrency(insights.totalPrivateValue) : 'N/A'}
          />
          <Stat label="Event seats booked" value={insights.totalEventSeats} />
          <Stat label="Reminder-only events" value={insights.reminderOnlyEvents} />
          <Stat label="First booking" value={formatDateForMetric(insights.firstBookingAt)} />
          <Stat label="Most recent booking" value={formatDateForMetric(insights.latestBookingAt)} />
        </StatGrid>

        <div className="grid gap-6 lg:grid-cols-3">
          <Card>
            <CardHeader title="Behaviour Signals" />
            <CardBody>
              <div className="space-y-2 text-sm text-text">
                <p>
                  Favourite category:{' '}
                  <span className="font-medium">
                    {insights.topCategory
                      ? `${insights.topCategory.categoryName} (${insights.topCategory.timesAttended})`
                      : 'No attendance data'}
                  </span>
                </p>
                <p>
                  Top interest: <span className="font-medium">{pair(insights.topInterest)}</span>
                </p>
                <p>
                  Preferred table purpose: <span className="font-medium">{pair(insights.topTablePurpose)}</span>
                </p>
                <p>
                  Preferred booking day: <span className="font-medium">{pair(insights.preferredDay)}</span>
                </p>
                <p>
                  Disrupted bookings: <span className="font-medium">{insights.disruptedBookings}</span>
                </p>
              </div>
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Event Category Preferences" />
            <CardBody>
              {topPreferences.length === 0 ? (
                <Empty size="sm" title="No event preferences yet" />
              ) : (
                <div className="space-y-3">
                  {topPreferences.map((preference) => (
                    <div key={preference.categoryId}>
                      <div className="mb-1 flex items-center justify-between text-xs text-text-muted">
                        <span>{preference.categoryName}</span>
                        <span>{preference.timesAttended}</span>
                      </div>
                      <ProgressBar
                        size="md"
                        value={Math.max((preference.timesAttended / maxAttendance) * 100, 6)}
                        label={`${preference.categoryName}: attended ${preference.timesAttended} times`}
                      />
                    </div>
                  ))}
                </div>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Booking Mix" />
            <CardBody className="space-y-4">
              <div className="space-y-2">
                <SubHeading>By type</SubHeading>
                {(
                  [
                    ['Event bookings', insights.sourceCounts.event],
                    ['Table bookings', insights.sourceCounts.table],
                    ['Private bookings', insights.sourceCounts.private],
                    ['Parking bookings', insights.sourceCounts.parking],
                  ] as const
                ).map(([label, count]) => (
                  <div key={label} className="flex items-center justify-between text-sm text-text">
                    <span>{label}</span>
                    <span className="font-medium">{count}</span>
                  </div>
                ))}
              </div>
              <div className="space-y-2 border-t border-border pt-4">
                <SubHeading>By status</SubHeading>
                {insights.statusMix.length === 0 ? (
                  <Empty size="sm" title="No booking statuses yet" />
                ) : (
                  insights.statusMix.map(([status, count]) => (
                    <div key={status} className="flex items-center justify-between text-sm text-text">
                      <span>{status}</span>
                      <span className="font-medium">{count}</span>
                    </div>
                  ))
                )}
              </div>
            </CardBody>
          </Card>
        </div>
      </div>
    </Section>
  )
}
