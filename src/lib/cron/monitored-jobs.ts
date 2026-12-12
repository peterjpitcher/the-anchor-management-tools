/**
 * The scheduled jobs the daily check watches (BK-116, customer bookings review of 24 October
 * 2026): each one writes a `cron_job_runs` row as it runs, through `withCronRun` or its own
 * run record, so the check can see a job that failed, was cut off, or stopped running.
 *
 * vercel.json is the source of truth for when each job runs. `intervalMinutes` restates its
 * schedule so the check knows how long a silence is too long, and
 * tests/guards/cron-max-duration.test.ts fails if the two stop agreeing, if a job here is no
 * longer scheduled, or if its route stops recording under this name.
 */

export type MonitoredCronRecording = 'every_run' | 'hourly' | 'own'

export type MonitoredCronJob = {
  /** The `cron_job_runs.job_name` the route records under. */
  jobName: string
  /** The route, as vercel.json names it (without its query string). */
  path: string
  /** Minutes between scheduled runs, from vercel.json. */
  intervalMinutes: number
  /** The route's maxDuration, in seconds. A run still `running` after this did not finish. */
  maxDurationSeconds: number
  /** How the route records its runs: through withCronRun, or with its own run record. */
  recording: MonitoredCronRecording
  /** What the job does, in the words the alert email uses. */
  label: string
  /**
   * When this job joined the watch list (ISO timestamp), for a job added after run recording
   * began. Until the job records its first completed run, the check does not call it missing
   * before this plus its allowed gap, so a job that has simply not been due yet since the deploy
   * does not raise a false "no completed run" alert the next morning. Leave it out for a job that
   * was watched from the start. Set it to the release day or later: one more than the allowed gap
   * (about two days for a daily job) before the deploy brings the false alert back.
   */
  monitoredFrom?: string
}

/**
 * The five table booking jobs and the table booking watch joined the list together (owner
 * decisions, 22 November 2026). The date leaves a week for that release to go out, as the staff
 * training release did; see `monitoredFrom` above. If the release goes out later than this date,
 * move it, or the three daily jobs raise a false "no completed run" the morning after.
 */
const TABLE_BOOKING_JOBS_WATCHED_FROM = '2026-11-29T00:00:00.000Z'

export const MONITORED_CRON_JOBS: readonly MonitoredCronJob[] = [
  {
    jobName: 'job-queue',
    path: '/api/jobs/process',
    intervalMinutes: 1,
    maxDurationSeconds: 60,
    recording: 'hourly',
    label: 'Job queue (queued texts, emails and other background work)',
  },
  {
    jobName: 'event-booking-holds',
    path: '/api/cron/event-booking-holds',
    intervalMinutes: 5,
    maxDurationSeconds: 60,
    recording: 'hourly',
    label: 'Event and table booking hold expiry',
  },
  {
    jobName: 'event-paypal-reconciliation',
    path: '/api/cron/event-paypal-reconciliation',
    intervalMinutes: 15,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Event ticket PayPal check',
  },
  {
    jobName: 'event-payment-reminders',
    path: '/api/cron/event-payment-reminders',
    intervalMinutes: 15,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Event payment reminders',
  },
  {
    jobName: 'paypal-deposit-reconciliation',
    path: '/api/cron/paypal-deposit-reconciliation',
    intervalMinutes: 15,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Private hire deposit PayPal check',
  },
  {
    jobName: 'event-guest-engagement',
    path: '/api/cron/event-guest-engagement',
    intervalMinutes: 15,
    maxDurationSeconds: 300,
    recording: 'own',
    label: 'Event and table guest reminders and review asks',
  },
  {
    jobName: 'event-guest-details-reminders',
    path: '/api/cron/event-guest-details-reminders',
    intervalMinutes: 1440,
    maxDurationSeconds: 120,
    recording: 'every_run',
    label: 'Event guest details reminders',
  },
  {
    jobName: 'private-bookings-expire-holds',
    path: '/api/cron/private-bookings-expire-holds',
    intervalMinutes: 1440,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Private hire hold expiry',
  },
  {
    jobName: 'private-booking-monitor',
    path: '/api/cron/private-booking-monitor',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'own',
    label: 'Private hire reminders and chasers',
  },
  {
    jobName: 'website-refusals-summary',
    path: '/api/cron/website-refusals-summary',
    intervalMinutes: 1440,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Daily summary of website bookings turned away',
  },
  {
    jobName: 'signing-reminders',
    path: '/api/cron/signing-reminders',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Document signing reminders, expiry and finishing',
    // First recorded in the staff training release. The date leaves a week for that release to
    // go out; a job that never runs at all is then reported from two days after it.
    monitoredFrom: '2026-11-09T00:00:00.000Z',
  },
  {
    jobName: 'staff-documents-daily',
    path: '/api/cron/staff-documents-daily',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Staff documents: new starters, 18th birthdays, pay notices and outstanding list',
    // New on 12 December 2026; monitored from the day after the release (13 December 2026).
    monitoredFrom: '2026-12-13T00:00:00.000Z',
  },
  {
    jobName: 'training-daily',
    path: '/api/cron/training-daily',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Staff training sweep, certificates and reminders',
    // New in the staff training release; see signing-reminders above.
    monitoredFrom: '2026-11-09T00:00:00.000Z',
  },
  {
    jobName: 'right-to-work-daily',
    path: '/api/cron/right-to-work-daily',
    intervalMinutes: 1440,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Right to work: missing checks list and expiry warnings',
    // New in the right to work release (12 December 2026); see signing-reminders above.
    monitoredFrom: '2026-12-14T00:00:00.000Z',
  },
  {
    jobName: 'christmas-follow-ups',
    path: '/api/cron/christmas-follow-ups',
    // vercel.json runs it at 09:00 and 10:00 UTC so one run lands at 10:00 London all year; it
    // records both, so a day without either is still a day without a run.
    intervalMinutes: 1440,
    maxDurationSeconds: 120,
    recording: 'every_run',
    label: 'Christmas booking follow-up emails and clear-out',
    // New in the Christmas funnel release (10 November 2026); see signing-reminders above.
    monitoredFrom: '2026-11-12T00:00:00.000Z',
  },
  {
    jobName: 'table-booking-deposit-timeout',
    path: '/api/cron/table-booking-deposit-timeout',
    intervalMinutes: 5,
    maxDurationSeconds: 60,
    recording: 'hourly',
    label: 'Table deposit holds: reminders and letting lapsed holds go',
    monitoredFrom: TABLE_BOOKING_JOBS_WATCHED_FROM,
  },
  {
    jobName: 'table-booking-paypal-reconciliation',
    path: '/api/cron/table-booking-paypal-reconciliation',
    intervalMinutes: 60,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Table deposit PayPal check',
    monitoredFrom: TABLE_BOOKING_JOBS_WATCHED_FROM,
  },
  {
    jobName: 'table-booking-confirm',
    path: '/api/cron/table-booking-confirm',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Table booking confirm reminders',
    monitoredFrom: TABLE_BOOKING_JOBS_WATCHED_FROM,
  },
  {
    jobName: 'table-booking-confirm-nudge',
    path: '/api/cron/table-booking-confirm-nudge',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Table booking confirm text nudge',
    // New in the reminder reliability release (13 December 2026); see signing-reminders above.
    monitoredFrom: '2026-12-13T00:00:00.000Z',
  },
  {
    jobName: 'preorder-reminders',
    path: '/api/cron/preorder-reminders',
    // vercel.json runs it at 09:00 and 12:00 UTC and both runs do work. The check counts it as
    // once a day, so a day with neither run is reported; losing one of the two is not.
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Pre-order reminders and kitchen cutoff digests',
    monitoredFrom: TABLE_BOOKING_JOBS_WATCHED_FROM,
  },
  {
    jobName: 'preorder-reports',
    path: '/api/cron/preorder-reports',
    intervalMinutes: 1440,
    maxDurationSeconds: 300,
    recording: 'every_run',
    label: 'Pre-order report (seat changes and withdrawn choices)',
    monitoredFrom: TABLE_BOOKING_JOBS_WATCHED_FROM,
  },
  {
    jobName: 'table-booking-watch',
    path: '/api/cron/table-booking-watch',
    intervalMinutes: 60,
    maxDurationSeconds: 60,
    recording: 'every_run',
    label: 'Table booking watch (website bookings stopped or cannot reach us)',
    monitoredFrom: TABLE_BOOKING_JOBS_WATCHED_FROM,
  },
  {
    jobName: 'table-booking-no-shows',
    path: '/api/cron/table-booking-no-shows',
    // Hourly, so a trading day is swept within the hour after it ends; only the run at 10:00
    // London sends the morning-after emails.
    intervalMinutes: 60,
    maxDurationSeconds: 120,
    recording: 'hourly',
    label: 'Table booking end-of-day no-shows and the morning-after email',
    // New on 22 November 2026; see signing-reminders above.
    monitoredFrom: '2026-11-24T00:00:00.000Z',
  },
]

/** Slack on top of twice the interval, for Vercel starting a run a little late. */
export const MISSED_RUN_SLACK_MINUTES = 5

/**
 * The longest gap between completed runs before the check calls it a missed run: twice the
 * interval, and never under two hours for a job that records one row an hour.
 */
export function allowedGapMinutes(job: Pick<MonitoredCronJob, 'intervalMinutes' | 'recording'>): number {
  const twice = job.intervalMinutes * 2
  const floor = job.recording === 'hourly' ? 120 : 0
  return Math.max(twice, floor) + MISSED_RUN_SLACK_MINUTES
}
