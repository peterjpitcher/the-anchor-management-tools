import { checkUserPermission } from '@/app/actions/rbac';
import { redirect } from 'next/navigation';
import { Alert, PageLayout } from '@/ds';
import { createClient } from '@/lib/supabase/server';
import { ensurePayrollPeriodsAhead, getPayrollMonthData, getOrCreatePayrollPeriod } from '@/app/actions/payroll';
import type { PayrollMonthApproval, PayrollPeriod } from '@/app/actions/payroll';
import { getRotaWeekDayInfo } from '@/app/actions/rota-day-info';
import { formatDateInLondon, getTodayIsoDate } from '@/lib/dateUtils';
import { addPayrollMonths, buildPayrollMonthOptions } from '@/lib/rota/payroll-periods';
import { parsePayrollMonthParams } from '@/lib/rota/payroll-guards';
import PayrollClient from './PayrollClient';
import { PartialLoadAlert } from '../_shared/PartialLoadAlert';
import { getRotaNavItems } from '../_shared/nav';

export const dynamic = 'force-dynamic';

interface PayrollPageProps {
  searchParams: Promise<{ year?: string; month?: string }>;
}

export default async function PayrollPage({ searchParams }: PayrollPageProps) {
  const [canView, canApprove, canSend, canExport] = await Promise.all([
    checkUserPermission('payroll', 'view'),
    checkUserPermission('payroll', 'approve'),
    checkUserPermission('payroll', 'send'),
    checkUserPermission('payroll', 'export'),
  ]);
  if (!canView) redirect('/');

  const resolvedParams = await Promise.resolve(searchParams ?? {});
  const params = resolvedParams as { year?: string; month?: string };

  const todayIso = getTodayIsoDate();
  const availablePeriods = await ensurePayrollPeriodsAhead(todayIso);
  const defaultPeriod = availablePeriods[0];
  const supabase = await createClient();

  // A month from the URL is used only when it is a real month (month=13 used to crash the
  // page). With none, the page opens on the latest closed month still waiting to go to the
  // accountant, which is the one a manager needs to finish; otherwise on the current month.
  let selected = parsePayrollMonthParams(params);
  if (!selected) {
    const previous = addPayrollMonths(defaultPeriod, -1);
    const { data: previousApproval, error: previousApprovalError } = await supabase
      .from('payroll_month_approvals')
      .select('email_sent_at')
      .eq('year', previous.year)
      .eq('month', previous.month)
      .maybeSingle();
    selected = !previousApprovalError && !previousApproval?.email_sent_at
      ? previous
      : { year: defaultPeriod.year, month: defaultPeriod.month };
  }
  const { year, month } = selected;

  // The period's start and end dates define the range for everything below, so it is read
  // first (it may be created) and passed on rather than read again.
  const payrollPeriod = (
    availablePeriods.find(period => period.year === year && period.month === month)
    ?? await getOrCreatePayrollPeriod(year, month)
  ) as PayrollPeriod;

  const [payrollResult, approvalResult, navItems, dayInfo] = await Promise.all([
    getPayrollMonthData(year, month, payrollPeriod),
    // Everything but the snapshot, which can be large and the screen never shows.
    supabase
      .from('payroll_month_approvals')
      .select('id, year, month, approved_at, approved_by, email_sent_at, email_sent_by, stale_since')
      .eq('year', year)
      .eq('month', month)
      .maybeSingle(),
    getRotaNavItems(),
    getRotaWeekDayInfo(payrollPeriod.period_start, payrollPeriod.period_end),
  ]);

  const monthLabel = formatDateInLondon(`${year}-${String(month).padStart(2, '0')}-01T12:00:00Z`, {
    month: 'long',
    year: 'numeric',
  });

  const monthOptions = buildPayrollMonthOptions(defaultPeriod);

  const approval = approvalResult.data ? ({ ...approvalResult.data, snapshot: null } as PayrollMonthApproval) : null;

  // One header for every state, so a failed load keeps the page's title, month and tabs.
  const layoutProps = {
    title: 'Rota',
    subtitle: `Payroll: ${monthLabel}`,
    navItems,
  };

  if (!payrollResult.success) {
    return (
      <PageLayout {...layoutProps}>
        <Alert tone="danger" title="Could not load payroll">{payrollResult.error}</Alert>
      </PageLayout>
    );
  }

  // PayrollClient renders the PageLayout itself: its header actions (approve, email, export)
  // follow the approval it holds in state.
  return (
    <PayrollClient
      layout={layoutProps}
      notice={
        <PartialLoadAlert
          missing={approvalResult.error ? ['approval status'] : []}
          consequence="this month may already be approved even though it shows as pending"
        />
      }
      year={year}
      month={month}
      rows={payrollResult.data}
      employees={payrollResult.employees}
      approval={approval}
      period={payrollPeriod}
      canApprove={canApprove}
      canSend={canSend}
      canExport={canExport}
      monthOptions={monthOptions}
      dayInfo={dayInfo}
    />
  );
}
