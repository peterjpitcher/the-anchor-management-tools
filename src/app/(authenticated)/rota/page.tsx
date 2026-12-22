import { checkUserPermission } from '@/app/actions/rbac';
import { redirect } from 'next/navigation';
import { generateRotaFeedToken } from '@/lib/portal/calendar-token';
import { getRotaFeedTokenVersion } from '@/lib/portal/calendar-token-versions';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { PageLayout, Icon, LinkButton } from '@/ds';
import RotaMoreMenu from './RotaMoreMenu';
import { PartialLoadAlert } from './_shared/PartialLoadAlert';
import {
  getOrCreateRotaWeek,
  getWeekShifts,
  getActiveEmployeesForRota,
  getLeaveDaysForWeek,
  getRotaSummaryForWeek,
  type OpenShiftRequestSummary,
  type RejectedShiftRecord,
} from '@/app/actions/rota';
import { getShiftTemplates } from '@/app/actions/rota-templates';
import { getDepartments } from '@/app/actions/budgets';
import { getRotaWeekDayInfo } from '@/app/actions/rota-day-info';
import type { RotaDayInfo } from '@/app/actions/rota-day-info';
import RotaGrid from './RotaGrid';
import RotaPublishStatus from './RotaPublishStatus';
import { getRotaNavItems } from './_shared/nav';
import { getRotaOpeningExceptions } from '@/lib/rota/opening-exceptions-query';
import type { PublishedShiftSnapshot } from '@/lib/rota/publish-status';
import { getTodayIsoDate } from '@/lib/dateUtils';
import { displayName } from '@/lib/employees/display-name';
import { getRotaWorkingTimeCheck } from '@/lib/rota/working-time-query';

export const dynamic = 'force-dynamic';

/**
 * Monday of the week containing the given YYYY-MM-DD date. The arithmetic is done
 * in UTC on a plain date, so it never shifts with the server timezone. The date
 * itself must always come from `getTodayIsoDate()`, which reads the London day:
 * deriving it from `new Date()` opened the previous week for the first hour of
 * every Monday in British Summer Time, and the pub trades past midnight.
 */
function getMondayIsoOfWeek(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().split('T')[0];
}

function formatWeekRange(start: string, end: string): string {
  // Both dates are UTC midnights, so they are formatted in UTC: the label never moves a day
  // with the server's zone.
  const s = new Date(start + 'T00:00:00Z');
  const e = new Date(end + 'T00:00:00Z');
  const startStr = s.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const endStr = e.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `${startStr} – ${endStr}`;
}

type EmployeeNameRow = { first_name: string | null; last_name: string | null; preferred_name: string | null };

function employeeDisplayName(employee: { first_name: string | null; last_name: string | null; preferred_name?: string | null }): string {
  return displayName(employee, 'Unknown staff member');
}

interface RotaPageProps {
  searchParams: Promise<{ week?: string; shift?: string }>;
}

export default async function RotaPage({ searchParams }: RotaPageProps) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect('/');
  // Started now and awaited where the feed link is built, so it adds no round trip of its own.
  const feedVersionPromise = getRotaFeedTokenVersion(user.id).catch(() => null);

  const [
    canView,
    canEdit,
    canPublish,
    canManageSettings,
    canViewLeave,
    canCreateLeave,
    canEditLeave,
  ] = await Promise.all([
    checkUserPermission('rota', 'view', user.id),
    checkUserPermission('rota', 'edit', user.id),
    checkUserPermission('rota', 'publish', user.id),
    checkUserPermission('settings', 'manage', user.id),
    checkUserPermission('leave', 'view', user.id),
    checkUserPermission('leave', 'create', user.id),
    checkUserPermission('leave', 'edit', user.id),
  ]);
  if (!canView) redirect('/');

  const resolvedParams = await Promise.resolve(searchParams ?? {});
  const weekParam = (resolvedParams as { week?: string })?.week;
  const selectedShiftId = (resolvedParams as { shift?: string })?.shift;

  // Resolve weekStart to a Monday, defaulting to the London today rather than the
  // server's UTC instant.
  const weekStart = getMondayIsoOfWeek(
    weekParam && /^\d{4}-\d{2}-\d{2}$/.test(weekParam) ? weekParam : getTodayIsoDate(),
  );

  // Build Mon–Sun date array, in UTC to avoid BST midnight-shift duplicates
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(weekStart + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().split('T')[0];
  });

  const weekEnd = days[6];
  const admin = createAdminClient();

  // Stage one: everything that needs only the week's dates.
  const [
    weekResult,
    employeesResult,
    shiftsResult,
    templatesResult,
    leaveDaysResult,
    dayInfoResult,
    deptResult,
    openingExceptions,
    navItems,
    { data: rejectedShiftRows },
  ] = await Promise.all([
    getOrCreateRotaWeek(weekStart),
    getActiveEmployeesForRota(weekStart),
    getWeekShifts(weekStart, user.id),
    getShiftTemplates(),
    getLeaveDaysForWeek(weekStart),
    getRotaWeekDayInfo(weekStart, weekEnd),
    getDepartments(),
    // Opening-hours exceptions for the whole displayed week, fetched alongside
    // everything else rather than per day.
    getRotaOpeningExceptions(weekStart, weekEnd),
    // The section tab row, badged the same on every rota page.
    getRotaNavItems(),
    admin
      .from('rota_shift_rejections')
      .select('id, shift_id, employee_id, week_id, shift_date, start_time, end_time, unpaid_break_minutes, department, notes, is_overnight, name, rejection_note, rejected_at, rejected_by, created_at')
      .gte('shift_date', weekStart)
      .lte('shift_date', weekEnd)
      .order('shift_date', { ascending: true })
      .order('start_time', { ascending: true }),
  ]);

  // One header for every state, so a failed load keeps the page's title, week and tabs.
  const layoutProps = {
    title: 'Rota',
    subtitle: `Rota: the week of ${formatWeekRange(weekStart, weekEnd)}`,
    navItems,
  };

  if (!weekResult.success) {
    return (
      <PageLayout
        {...layoutProps}
        error={weekResult.error ?? 'Failed to load rota data. Please try again.'}
      />
    );
  }

  if (!shiftsResult.success) {
    return (
      <PageLayout
        {...layoutProps}
        error={shiftsResult.error ?? 'Failed to load shifts. Please try again.'}
      />
    );
  }

  const week = weekResult.data;
  // These loads still leave a usable rota when they fail, so the page says what is missing
  // rather than showing an empty staff list or palette as if there were nothing to show.
  const partialLoadFailures = [
    !employeesResult.success ? 'staff list' : null,
    !templatesResult.success ? 'shift templates' : null,
    !leaveDaysResult.success ? 'holidays' : null,
    !deptResult.success ? 'departments' : null,
  ].filter((name): name is string => Boolean(name));
  const employees = employeesResult.success ? employeesResult.data : [];
  const shifts = shiftsResult.data;
  const templates = templatesResult.success ? templatesResult.data.filter(t => t.is_active) : [];
  const leaveDays = leaveDaysResult.success ? leaveDaysResult.data : [];
  const departments = deptResult.success ? deptResult.data : [];
  const dayInfo: Record<string, RotaDayInfo> = dayInfoResult ?? {};
  const openShiftIds = shifts.filter(shift => shift.is_open_shift).map(shift => shift.id);

  // Stage two: the reads that need the week row, its shifts or its staff list, all at once. The
  // shift audit history is not read here: the shift modal loads it when it opens.
  const [summaryResult, { data: openShiftRequestRows }, { data: publishedShiftRows }, workingTimeCheck] = await Promise.all([
    getRotaSummaryForWeek(weekStart, days, employees),
    openShiftIds.length
      ? supabase
          .from('rota_open_shift_requests')
          .select('id, shift_id, employee_id, note, status, requested_at, employees(first_name, last_name, preferred_name)')
          .in('shift_id', openShiftIds)
          .order('requested_at', { ascending: false })
      : Promise.resolve({ data: [] }),
    week.status === 'published'
      ? admin
          .from('rota_published_shifts')
          .select('id, employee_id, shift_date, start_time, end_time, unpaid_break_minutes, department, status, notes, is_overnight, is_open_shift, name')
          .eq('week_id', week.id)
      : Promise.resolve({ data: [] }),
    // Young-worker and rest-break warnings, for the people who build and publish the rota.
    canEdit || canPublish ? getRotaWorkingTimeCheck(admin, weekStart, shifts) : Promise.resolve(null),
  ]);
  const workingTimeWarnings = workingTimeCheck?.ok ? workingTimeCheck.warnings : [];
  const workingTimeCheckFailed = workingTimeCheck?.ok === false;
  if (workingTimeCheckFailed) partialLoadFailures.push('working hours checks');
  const rotaSummary = summaryResult.success ? summaryResult.data : null;
  const canViewSpend = summaryResult.success ? summaryResult.canViewSpend : false;
  const canViewSalesTargets = summaryResult.success ? summaryResult.canViewSalesTargets : false;
  const canEditSalesTargets = summaryResult.success ? summaryResult.canEditSalesTargets : false;

  type OpenShiftRequestRow = {
    id: string;
    shift_id: string;
    employee_id: string;
    note: string | null;
    status: OpenShiftRequestSummary['status'];
    requested_at: string;
    employees: EmployeeNameRow | EmployeeNameRow[] | null;
  };

  const openShiftRequests: OpenShiftRequestSummary[] = ((openShiftRequestRows ?? []) as OpenShiftRequestRow[]).map((row) => {
    const employeeRow = Array.isArray(row.employees) ? row.employees[0] : row.employees;
    const employeeName = employeeDisplayName(employeeRow ?? { first_name: null, last_name: null, preferred_name: null });
    return {
      id: row.id,
      shift_id: row.shift_id,
      employee_id: row.employee_id,
      employee_name: employeeName,
      note: row.note ?? null,
      status: row.status,
      requested_at: row.requested_at,
    };
  });
  const rejectedShifts = (rejectedShiftRows ?? []) as RejectedShiftRecord[];
  const publishedShifts = (publishedShiftRows ?? []) as PublishedShiftSnapshot[];

  // Per-user HMAC token: no global secret reaches the browser
  // The link version moves when the person resets their link; a failed read shows the original
  // link, which then simply fails to verify if it has been reset.
  const feedToken = generateRotaFeedToken(user.id, (await feedVersionPromise) ?? 0);
  const feedUrl = `${process.env.NEXT_PUBLIC_APP_URL}/api/rota/feed?token=${feedToken}&uid=${user.id}`;

  return (
    <PageLayout
      {...layoutProps}
      headerActions={
        <>
          {/* The calendar feed and the settings outside the tab row (Shift Templates and Rota
              Settings are tabs) sit in the More menu, so the header shows at most three actions. */}
          <RotaMoreMenu
            feedUrl={feedUrl}
            showCalendarSync={Boolean(process.env.GOOGLE_CALENDAR_ROTA_ID)}
            links={canManageSettings ? [
              { key: 'pay-bands', label: 'Pay Bands', href: '/settings/pay-bands', icon: 'cash' },
              { key: 'budgets', label: 'Budgets', href: '/settings/budgets', icon: 'barChart' },
            ] : []}
          />
          <LinkButton
            href={`/api/rota/pdf?week=${weekStart}`}
            download
            size="sm"
            variant="secondary"
            icon={<Icon name="download" size={16} />}
          >
            Download PDF
          </LinkButton>
          {/* For publishers, the primary Publish action, last. The week's status is the Badge on
              the Schedule card. */}
          <RotaPublishStatus
            week={week}
            shifts={shifts}
            publishedShifts={publishedShifts}
            canPublish={canPublish}
            employees={employees}
            workingTimeWarnings={workingTimeWarnings}
            workingTimeCheckFailed={workingTimeCheckFailed}
          />
        </>
      }
    >
      <PartialLoadAlert missing={partialLoadFailures} consequence="the rota below may be incomplete" />
      <RotaGrid
        key={weekStart}
        week={week}
        shifts={shifts}
        publishedShifts={publishedShifts}
        employees={employees}
        templates={templates}
        leaveDays={leaveDays}
        weekStart={weekStart}
        days={days}
        canEdit={canEdit}
        canViewLeave={canViewLeave}
        canCreateLeave={canCreateLeave}
        canEditLeave={canEditLeave}
        departments={departments}
        dayInfo={dayInfo}
        openingExceptions={openingExceptions}
        periodSummary={rotaSummary}
        canViewSpend={canViewSpend}
        canViewSalesTargets={canViewSalesTargets}
        canEditSalesTargets={canEditSalesTargets}
        openShiftRequests={openShiftRequests}
        selectedShiftId={selectedShiftId}
        rejectedShifts={rejectedShifts}
        workingTimeWarnings={workingTimeWarnings}
      />
    </PageLayout>
  );
}
