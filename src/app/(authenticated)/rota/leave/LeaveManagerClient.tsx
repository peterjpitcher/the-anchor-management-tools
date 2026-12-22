'use client';

import { useState, useTransition } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  DescriptionList,
  Empty,
  FormFooter,
  IconButton,
  Input,
  Modal,
  ProgressBar,
  Segmented,
  toast,
  Icon,
} from '@/ds';
import { deleteLeaveRequest, reviewLeaveRequest, updateLeaveRequestDates } from '@/app/actions/leave';
import type { LeaveRequest } from '@/app/actions/leave';
import type { RotaSettings } from '@/app/actions/rota-settings';
import { formatDateInLondon } from '@/lib/dateUtils';
import { ROTA_LEAVE_STATUS_LABEL, rotaLeaveStatusLabel, rotaLeaveStatusTone } from '@/lib/rota/status-ui';
import { leaveTypeLabel } from '@/lib/employees/leave-type-labels';
import { formatHolidayYear } from '@/lib/leave/working-days';
import {
  LEAVE_ALLOWANCE_TEXT_CLASSES,
  LEAVE_ALLOWANCE_TONE,
  type LeaveAllowanceState,
} from '../_shared/status-ui';

interface LeaveManagerClientProps {
  initialRequests: LeaveRequest[];
  employeeMap: Record<string, string>; // employee_id -> display name
  canApprove: boolean;
  canEdit: boolean;
  usageMap: Record<string, { count: number; allowance: number }>; // `${emp_id}:${year}` -> usage
  /** Allowance days each request costs in its holiday year, `${request_id}:${year}`. */
  requestDays?: Record<string, number>;
  /** When the holiday year starts, so a 1 January year reads "2026" and not "2026/27". */
  holidayYearStart: HolidayYearStart;
}

type HolidayYearStart = Pick<RotaSettings, 'holidayYearStartMonth' | 'holidayYearStartDay'>;

type LeaveFilter = 'all' | 'pending' | 'approved' | 'declined';

function daysBetween(start: string, end: string): number {
  const ms = new Date(end + 'T00:00:00Z').getTime() - new Date(start + 'T00:00:00Z').getTime();
  return Math.round(ms / 86400000) + 1;
}

/** A leave date (YYYY-MM-DD). It is a UTC midnight, formatted in UTC so it never moves a day. */
function formatDate(isoDate: string): string {
  return new Date(isoDate + 'T00:00:00Z').toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

/** When the request was made: a timestamp, shown as its London day. */
function formatSubmitted(timestamp: string): string {
  return formatDateInLondon(timestamp, { day: 'numeric', month: 'short', year: 'numeric' });
}

function getUsageProgress(usage: { count: number; allowance: number }) {
  const allowance = Number.isFinite(usage.allowance) ? Math.max(0, usage.allowance) : 0;
  const count = Number.isFinite(usage.count) ? Math.max(0, usage.count) : 0;
  const isOverAllowance = allowance > 0 && count >= allowance;
  const percent = allowance > 0 ? Math.min(100, Math.round((count / allowance) * 100)) : 0;
  const state: LeaveAllowanceState = isOverAllowance ? 'over' : 'within';

  return { allowance, count, isOverAllowance, percent, state };
}

function LeaveRequestRow({
  request,
  empName,
  canApprove,
  canEdit,
  onUpdated,
  onDeleted,
  usage,
  requestCost,
  holidayYearStart,
}: {
  request: LeaveRequest;
  empName: string;
  canApprove: boolean;
  canEdit: boolean;
  onUpdated: (updated: LeaveRequest) => void;
  onDeleted: (requestId: string) => void;
  usage?: { count: number; allowance: number };
  /** Allowance days this request costs; undefined when not known. */
  requestCost?: number;
  holidayYearStart: HolidayYearStart;
}) {
  const [expanded, setExpanded] = useState(false);
  const [managerNote, setManagerNote] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [editStartDate, setEditStartDate] = useState(request.start_date);
  const [editEndDate, setEditEndDate] = useState(request.end_date);
  const [editError, setEditError] = useState('');
  const [confirmDecision, setConfirmDecision] = useState<'approved' | 'declined' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isPending, startTransition] = useTransition();

  const days = daysBetween(request.start_date, request.end_date);
  const usageProgress = usage ? getUsageProgress(usage) : null;

  const runReview = async (decision: 'approved' | 'declined') => {
    const result = await reviewLeaveRequest(request.id, decision, managerNote || undefined);
    if (!result.success) throw new Error((result as { success: false; error: string }).error);
    toast.success(decision === 'approved' ? 'Request approved' : 'Request declined');
    if (result.warning) toast.error(result.warning);
    onUpdated({ ...request, status: decision, manager_note: managerNote || null });
    setExpanded(false);
  };

  const handleSaveDates = () => {
    setEditError('');
    if (new Date(editEndDate) < new Date(editStartDate)) {
      setEditError('End date must be on or after start date');
      return;
    }

    startTransition(async () => {
      const result = await updateLeaveRequestDates(request.id, editStartDate, editEndDate);
      if (!result.success) {
        setEditError(result.error);
        return;
      }
      toast.success('Request dates updated');
      onUpdated({ ...request, start_date: editStartDate, end_date: editEndDate });
      setEditOpen(false);
    });
  };

  const openEdit = () => {
    setEditStartDate(request.start_date);
    setEditEndDate(request.end_date);
    setEditError('');
    setEditOpen(true);
  };

  const runDelete = async () => {
    const result = await deleteLeaveRequest(request.id);
    if (!result.success) throw new Error(result.error);
    toast.success('Request deleted');
    onDeleted(request.id);
  };

  // What approving does to the allowance, so a quick approve from the list still shows it.
  const allowanceLine = usage && usage.allowance > 0 && requestCost !== undefined && requestCost > 0
    ? ` ${usage.count} of ${usage.allowance} days used; this takes it to ${usage.count + requestCost}${
        usage.count + requestCost > usage.allowance ? `, ${usage.count + requestCost - usage.allowance} over the allowance` : ''
      }.`
    : '';

  const holidayYear = formatHolidayYear(
    request.holiday_year,
    holidayYearStart.holidayYearStartMonth,
    holidayYearStart.holidayYearStartDay,
  );

  return (
    // The weekly Insights report links straight to a pending request as /rota/leave#leave-<id>.
    <li id={`leave-${request.id}`} className="scroll-mt-4 target:ring-2 target:ring-inset target:ring-primary">
      <div
        className="flex items-center justify-between px-4 py-3 cursor-pointer hover:bg-surface-hover transition-colors"
        onClick={() => setExpanded(v => !v)}
      >
        <div className="flex items-center gap-3 min-w-0">
          <Badge tone={rotaLeaveStatusTone(request.status)} size="sm">
            {rotaLeaveStatusLabel(request.status)}
          </Badge>
          <div className="min-w-0">
            <p className="text-sm font-medium text-text-strong truncate">{empName}</p>
            <p className="text-xs text-text-muted truncate">
              {formatDate(request.start_date)} – {formatDate(request.end_date)} · {days} day{days !== 1 ? 's' : ''}
            </p>
            {/* Each row says what it is: days a new starter cannot work are not holiday, and their
                allowance leaves them out, so the list must not read as if they were. On its own
                line, which wraps rather than truncates: placed before the dates on the line above,
                it pushed them behind the ellipsis on a phone, on exactly the rows it is for. */}
            <p className="text-xs text-text-muted">{leaveTypeLabel(request.leave_type)}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5 ml-3 shrink-0">
          {canApprove && request.status === 'pending' && !expanded && (
            <>
              <IconButton
                type="button"
                size="sm"
                onClick={e => { e.stopPropagation(); setConfirmDecision('approved'); }}
                disabled={isPending}
                className="text-success-fg hover:bg-success-soft"
                title="Approve"
                label={`Approve ${empName} holiday request`}
                icon={<Icon name="check" size={16} />}
              />
              <IconButton
                type="button"
                size="sm"
                onClick={e => { e.stopPropagation(); setConfirmDecision('declined'); }}
                disabled={isPending}
                className="text-danger-fg hover:bg-danger-soft"
                title="Decline"
                label={`Decline ${empName} holiday request`}
                icon={<Icon name="x" size={16} />}
              />
            </>
          )}
          {canEdit && (
            <>
              <IconButton
                type="button"
                size="sm"
                onClick={e => { e.stopPropagation(); openEdit(); }}
                className="text-text-muted hover:text-text-strong"
                title="Edit dates"
                label={`Edit ${empName} holiday request`}
                icon={<Icon name="edit" size={16} />}
              />
              <IconButton
                type="button"
                size="sm"
                onClick={e => { e.stopPropagation(); setConfirmDelete(true); }}
                className="text-danger-fg hover:bg-danger-soft"
                title="Delete request"
                label={`Delete ${empName} holiday request`}
                icon={<Icon name="trash" size={16} />}
              />
            </>
          )}
          {expanded ? (
            <Icon name="chevronUp" size={16} className="text-text-subtle" />
          ) : (
            <Icon name="chevronDown" size={16} className="text-text-subtle" />
          )}
        </div>
      </div>

      {expanded && (
        <div className="space-y-4 border-t border-border bg-surface-2 px-4 py-4">
          <DescriptionList
            columns={2}
            items={[
              { key: 'submitted', label: 'Submitted', value: formatSubmitted(request.created_at) },
              { key: 'year', label: 'Holiday year', value: holidayYear },
              ...(usageProgress
                ? [{
                    key: 'allowance',
                    label: `Allowance used (${holidayYear})`,
                    span: 2 as const,
                    value: (
                      <div className="flex items-center gap-2">
                        <ProgressBar
                          value={usageProgress.percent}
                          tone={LEAVE_ALLOWANCE_TONE[usageProgress.state]}
                          className="flex-1"
                        />
                        <span className={`text-xs font-medium ${LEAVE_ALLOWANCE_TEXT_CLASSES[usageProgress.state]}`}>
                          {usageProgress.count} / {usageProgress.allowance} days
                        </span>
                      </div>
                    ),
                  }]
                : []),
              ...(request.note
                ? [{ key: 'note', label: 'Employee note', span: 2 as const, value: <span className="italic">&ldquo;{request.note}&rdquo;</span> }]
                : []),
              ...(request.manager_note
                ? [{ key: 'manager-note', label: 'Manager note', span: 2 as const, value: request.manager_note }]
                : []),
            ]}
          />

          {canApprove && request.status === 'pending' && (
            <div className="space-y-3">
              <Input
                label="Manager note"
                placeholder="Optional"
                value={managerNote}
                onChange={e => setManagerNote(e.target.value)}
              />
              <FormFooter>
                {/* Declining cannot be undone from here, so it is red and confirms in red. */}
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  onClick={() => setConfirmDecision('declined')}
                  disabled={isPending}
                >
                  Decline
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => setConfirmDecision('approved')}
                  loading={isPending}
                >
                  Approve
                </Button>
              </FormFooter>
            </div>
          )}

          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="secondary" onClick={openEdit}>
                Edit Dates
              </Button>
              <Button type="button" size="sm" variant="danger" onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Editing a row's dates is a form, so it opens in a dialog like every other list edit. */}
      <Modal
        open={editOpen}
        onClose={() => { if (!isPending) setEditOpen(false); }}
        title="Edit Dates"
        description={empName}
        width="md"
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setEditOpen(false)} disabled={isPending}>
              Cancel
            </Button>
            <Button type="button" variant="primary" onClick={handleSaveDates} loading={isPending}>
              Save Changes
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              type="date"
              label="Start date"
              value={editStartDate}
              onChange={e => setEditStartDate(e.target.value)}
            />
            <Input
              type="date"
              label="End date"
              value={editEndDate}
              min={editStartDate}
              onChange={e => setEditEndDate(e.target.value)}
            />
          </div>
          {editError && <Alert tone="danger">{editError}</Alert>}
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmDecision !== null}
        onClose={() => setConfirmDecision(null)}
        onConfirm={async () => {
          if (!confirmDecision) return;
          await runReview(confirmDecision);
          setConfirmDecision(null);
        }}
        title={confirmDecision === 'approved' ? 'Approve Holiday Request' : 'Decline Holiday Request'}
        message={
          confirmDecision === 'approved'
            ? `Approve ${empName}'s holiday request for ${formatDate(request.start_date)} to ${formatDate(request.end_date)}?${allowanceLine}`
            : `Decline ${empName}'s holiday request for ${formatDate(request.start_date)} to ${formatDate(request.end_date)}? This will remove pending holiday days from the rota.`
        }
        confirmLabel={confirmDecision === 'approved' ? 'Approve' : 'Decline'}
        // Declining cannot be undone from here, so it is red; approving is the primary colour.
        tone={confirmDecision === 'approved' ? 'primary' : 'danger'}
      />

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={async () => {
          await runDelete();
          setConfirmDelete(false);
        }}
        title="Delete Holiday Request"
        message={`This removes ${empName}'s holiday request for ${formatDate(request.start_date)} to ${formatDate(request.end_date)}. This cannot be undone.`}
        confirmLabel="Delete"
        tone="danger"
      />
    </li>
  );
}

export default function LeaveManagerClient({
  initialRequests,
  employeeMap,
  canApprove,
  canEdit,
  usageMap,
  requestDays,
  holidayYearStart,
}: LeaveManagerClientProps) {
  const [requests, setRequests] = useState(initialRequests);
  const [filter, setFilter] = useState<LeaveFilter>('pending');

  const handleUpdated = (updated: LeaveRequest) => {
    setRequests(prev => prev.map(r => r.id === updated.id ? updated : r));
  };
  const handleDeleted = (requestId: string) => {
    setRequests(prev => prev.filter(r => r.id !== requestId));
  };

  const filtered = filter === 'all' ? requests : requests.filter(r => r.status === filter);
  const pendingCount = requests.filter(r => r.status === 'pending').length;

  // The same words as the status badges (ROTA_LEAVE_STATUS_LABEL), so "Pending approval" here
  // matches the badge on every pending request below.
  const filterOptions: Array<{ id: LeaveFilter; label: string }> = [
    {
      id: 'pending',
      label: pendingCount > 0 ? `${ROTA_LEAVE_STATUS_LABEL.pending} (${pendingCount})` : ROTA_LEAVE_STATUS_LABEL.pending,
    },
    { id: 'approved', label: ROTA_LEAVE_STATUS_LABEL.approved },
    { id: 'declined', label: ROTA_LEAVE_STATUS_LABEL.declined },
    { id: 'all', label: 'All' },
  ];

  return (
    <div className="space-y-4">
      {/* A status filter over the same list: a view switch, so Segmented. */}
      <Segmented
        aria-label="Show requests"
        options={filterOptions}
        value={filter}
        onChange={id => setFilter(id as LeaveFilter)}
      />

      <Card padding="none">
        {filtered.length === 0 ? (
          <Empty
            size="sm"
            icon="calendar"
            title={filter === 'all' ? 'No holiday requests yet' : 'No requests match these filters'}
          />
        ) : (
          <ul className="divide-y divide-border">
            {filtered.map(req => (
              <LeaveRequestRow
                key={req.id}
                request={req}
                empName={employeeMap[req.employee_id] ?? 'Unknown employee'}
                canApprove={canApprove}
                canEdit={canEdit}
                onUpdated={handleUpdated}
                onDeleted={handleDeleted}
                usage={usageMap[`${req.employee_id}:${req.holiday_year}`]}
                requestCost={requestDays ? requestDays[`${req.id}:${req.holiday_year}`] ?? 0 : undefined}
                holidayYearStart={holidayYearStart}
              />
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
