'use client';

import { salesTargetLabel } from '@/lib/handover/figureLabels';
import { memo, useState, useTransition, useCallback, useMemo, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragStartEvent,
  type DragEndEvent,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Empty,
  Input,
  ProgressBar,
  Spinner,
  Stat,
  StatGrid,
  toast,
  Icon,
  type IconName,
} from '@/ds';
import { formatDateInLondon, formatTime12Hour, getTodayIsoDate } from '@/lib/dateUtils';
import { moveShift, autoPopulateWeekFromTemplates, upsertRotaSalesTargetOverride } from '@/app/actions/rota';
import type { RotaWeek, RotaShift, RotaEmployee, LeaveDayWithRequest, OpenShiftRequestSummary, RejectedShiftRecord } from '@/app/actions/rota';
import type { ShiftTemplate } from '@/app/actions/rota-templates';
import type { Department } from '@/app/actions/budgets';
import type { RotaDayInfo } from '@/app/actions/rota-day-info';
import type { RotaSummary } from '@/lib/rota/summary';
import type { OpeningExceptionTone, RotaOpeningException } from '@/lib/rota/opening-exceptions';
import { shiftIsUnpublished, getRemovedPublishedShifts, type PublishedShiftSnapshot } from '@/lib/rota/publish-status';
import { calculatePaidHours } from '@/lib/rota/pay-math';
import { isInsideAcceptanceCutoff } from '@/lib/rota/acceptance-cutoff';
import { countsTowardHours } from '@/lib/rota/shift-counting';
import { displayName } from '@/lib/employees/display-name';
import type { WorkingTimeWarning } from '@/lib/rota/working-time';
import { WorkingTimeWarningList } from './_shared/WorkingTimeWarningList';
import { SHIFT_TEMPLATE_COLOURS, getShiftColourLabel, resolveShiftColour, shiftColourNeedsLightText } from '@/lib/rota/shift-template-colours';
import {
  ROTA_CALENDAR_NOTE_CLASSES,
  ROTA_DAY_INFO_CLASSES,
  ROTA_HOLIDAY_CLASSES,
  ROTA_SHIFT_STATUS_CLASSES,
  rotaDepartmentClasses,
} from '@/lib/rota/status-ui';
import ShiftDetailModal from './ShiftDetailModal';
import CreateShiftModal from './CreateShiftModal';
import BookHolidayModal from './BookHolidayModal';
import HolidayDetailModal from './HolidayDetailModal';
import AddShiftsModal from './AddShiftsModal';
import MarkSickModal from './MarkSickModal';
import {
  LABOUR_SHARE_CELL_CLASSES,
  LABOUR_SHARE_LABEL,
  LABOUR_SHARE_TEXT_CLASSES,
  LABOUR_SHARE_TONE,
  ROTA_CAPACITY_BAR_TONE,
  ROTA_CAPACITY_TEXT_CLASSES,
  ROTA_HOURS_LIMIT_TEXT_CLASSES,
  ROTA_OPEN_SHIFTS_TONE,
  ROTA_STAT_TONE,
  ROTA_WAGES_COSTING_TONE,
  ROTA_WEEK_PUBLISH_ICON,
  ROTA_WEEK_PUBLISH_LABEL,
  ROTA_WEEK_PUBLISH_TONE,
  rotaCapacityState,
  type RotaWeekPublishState,
} from './_shared/status-ui';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RotaGridProps {
  week: RotaWeek;
  shifts: RotaShift[];
  publishedShifts: PublishedShiftSnapshot[];
  employees: RotaEmployee[];
  templates: ShiftTemplate[];
  leaveDays: LeaveDayWithRequest[];
  weekStart: string;
  days: string[]; // 7 ISO date strings, Mon–Sun
  canEdit: boolean;
  canViewLeave: boolean;
  canCreateLeave: boolean;
  canEditLeave: boolean;
  departments: Department[];
  dayInfo: Record<string, RotaDayInfo>;
  /** Days in this week where opening hours differ from the regular week, keyed by ISO date. */
  openingExceptions?: Record<string, RotaOpeningException>;
  periodSummary: RotaSummary | null;
  canViewSpend: boolean;
  canViewSalesTargets: boolean;
  canEditSalesTargets: boolean;
  openShiftRequests?: OpenShiftRequestSummary[];
  selectedShiftId?: string;
  rejectedShifts?: RejectedShiftRecord[];
  workingTimeWarnings?: WorkingTimeWarning[];
}

type ActiveItem = { type: 'shift'; shift: RotaShift };

type CouldntWorkTarget = {
  shift: RotaShift | null;
  employeeId: string;
  date: string;
};

// Static class strings per tone, because Tailwind cannot see dynamically built names. The
// week's banner is an Alert in the same tone.
const OPENING_EXCEPTION_CHIP_CLASSES: Record<OpeningExceptionTone, string> = {
  danger: 'bg-danger-soft text-danger-fg',
  warning: 'bg-warning-soft text-warning-fg',
  info: 'bg-info-soft text-info-fg',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function empDisplayName(emp: RotaEmployee): string {
  return displayName(emp, 'Unknown');
}

// Rota days are plain YYYY-MM-DD dates: read as UTC midnights and formatted in UTC, so a day
// never moves with the browser's or the server's zone. Today is the London day.
function formatDayHeader(iso: string): string {
  const d = new Date(iso + 'T00:00:00Z');
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
}

function isToday(iso: string): boolean {
  return iso === getTodayIsoDate();
}

function formatWeekRange(days: string[]): string {
  const s = new Date(days[0] + 'T00:00:00Z');
  const e = new Date(days[6] + 'T00:00:00Z');
  const startStr = s.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const endStr = e.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return `${startStr} – ${endStr}`;
}

const GBP = new Intl.NumberFormat('en-GB', {
  style: 'currency',
  currency: 'GBP',
  maximumFractionDigits: 0,
});

function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined) return '–';
  return GBP.format(value);
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '–';
  return `${value.toFixed(1)}%`;
}

function formatHours(value: number): string {
  return `${value.toFixed(1)}h`;
}

function inclusiveDayCount(startIso: string, endIso: string): number {
  const start = new Date(startIso + 'T00:00:00Z');
  const end = new Date(endIso + 'T00:00:00Z');
  return Math.max(1, Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1);
}

function periodMaxHours(emp: RotaEmployee, period: RotaSummary['payrollPeriod'] | undefined): number | null {
  if (!period || emp.max_weekly_hours === null) return null;
  return Math.round((emp.max_weekly_hours * inclusiveDayCount(period.start, period.end) / 7) * 10) / 10;
}

function employeeRole(emp: RotaEmployee): string {
  return emp.job_title?.trim() || 'No role';
}

// A job title is a category, not a state, so role groups take the brand and category
// colours. They used the status tones before, which put whole teams in "danger" red.
const ROLE_STYLES = [
  { header: 'bg-primary-soft border-border text-primary-soft-fg', chip: 'bg-primary-soft text-primary-soft-fg', stripe: 'border-l-primary' },
  { header: 'bg-cat-1-soft border-cat-1/20 text-cat-1-fg', chip: 'bg-cat-1-soft text-cat-1-fg', stripe: 'border-l-cat-1' },
  { header: 'bg-cat-2-soft border-cat-2/20 text-cat-2-fg', chip: 'bg-cat-2-soft text-cat-2-fg', stripe: 'border-l-cat-2' },
  { header: 'bg-cat-4-soft border-cat-4/20 text-cat-4-fg', chip: 'bg-cat-4-soft text-cat-4-fg', stripe: 'border-l-cat-4' },
  { header: 'bg-cat-7-soft border-cat-7/20 text-cat-7-fg', chip: 'bg-cat-7-soft text-cat-7-fg', stripe: 'border-l-cat-7' },
  { header: 'bg-surface-2 border-border text-text-muted', chip: 'bg-surface-2 text-text-muted', stripe: 'border-l-border-strong' },
] as const;

function roleStyle(role: string): typeof ROLE_STYLES[number] {
  let hash = 0;
  for (let i = 0; i < role.length; i += 1) hash = (hash + role.charCodeAt(i) * (i + 1)) % ROLE_STYLES.length;
  return ROLE_STYLES[hash];
}

function effectiveAcceptanceStatus(shift: RotaShift): RotaShift['acceptance_status'] {
  if (shift.acceptance_status) return shift.acceptance_status;
  if (shift.is_open_shift || shift.status !== 'scheduled') return null;

  return isInsideAcceptanceCutoff(shift.shift_date, shift.start_time, new Date())
    ? 'auto_accepted'
    : null;
}

function shiftAcceptanceDisplay(shift: RotaShift): {
  title: string;
  icon: 'check' | 'clock' | 'x';
  className: string;
  auto?: boolean;
} | null {
  if (shift.is_open_shift && shift.acceptance_status !== 'rejected') return null;
  const acceptanceStatus = effectiveAcceptanceStatus(shift);

  if (acceptanceStatus === 'accepted') {
    return {
      title: 'Accepted by staff',
      icon: 'check',
      className: ROTA_SHIFT_STATUS_CLASSES.accepted,
    };
  }

  if (acceptanceStatus === 'auto_accepted') {
    return {
      title: 'Auto-accepted by the two-week rule',
      icon: 'check',
      className: ROTA_SHIFT_STATUS_CLASSES.auto_accepted,
      auto: true,
    };
  }

  if (acceptanceStatus === 'rejected') {
    return {
      title: shift.is_open_shift ? 'Rejected by staff and now open' : 'Rejected by staff',
      icon: 'x',
      className: ROTA_SHIFT_STATUS_CLASSES.rejected,
    };
  }

  return {
    title: 'Waiting for staff response',
    icon: 'clock',
    className: ROTA_SHIFT_STATUS_CLASSES.pending,
  };
}

function ShiftAcceptanceIcon({ shift }: { shift: RotaShift }) {
  const display = shiftAcceptanceDisplay(shift);
  if (!display) return null;

  const iconName: IconName = display.icon === 'check'
    ? 'check'
    : display.icon === 'x'
      ? 'x'
      : 'clock';

  return (
    <span
      className={`absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full border shadow-xs ${display.className}`}
      title={display.title}
      aria-label={display.title}
    >
      <Icon name={iconName} size={12} />
      {display.auto && (
        <span className="absolute -bottom-1 -right-1 flex h-2.5 min-w-2.5 items-center justify-center rounded-full bg-success text-2xs font-bold leading-none text-on-dark">
          A
        </span>
      )}
    </span>
  );
}

function addWeeks(weekStart: string, n: number): string {
  const d = new Date(weekStart + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n * 7);
  return d.toISOString().split('T')[0];
}

function empWeekHours(employeeId: string, shifts: RotaShift[]): number {
  return shifts
    .filter(s => s.employee_id === employeeId && countsTowardHours(s))
    .reduce((sum, s) => sum + calculatePaidHours(s.start_time, s.end_time, s.unpaid_break_minutes, s.is_overnight), 0);
}

// ---------------------------------------------------------------------------
// Draggable shift block
// ---------------------------------------------------------------------------

// Memoised with stable props (a shared onSelect, not a fresh arrow per block), so a
// drag or a modal opening does not re-render every block on the grid.
const DraggableShiftBlock = memo(function DraggableShiftBlock({
  shift,
  colour,
  disabled,
  isDraft,
  warning,
  onSelect,
}: {
  shift: RotaShift;
  colour: string | null;
  disabled: boolean;
  isDraft: boolean;
  /** Working-time warnings for this shift, shown as a marker with the text on hover. */
  warning?: string;
  onSelect: (shift: RotaShift) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `shift:${shift.id}`,
    data: { type: 'shift', shift } satisfies ActiveItem,
    disabled,
  });

  const ph = calculatePaidHours(shift.start_time, shift.end_time, shift.unpaid_break_minutes, shift.is_overnight);
  const deptColour = rotaDepartmentClasses(shift.department);
  const sickColour = shift.status === 'sick' ? ROTA_SHIFT_STATUS_CLASSES.sick : '';
  const cancelColour = shift.status === 'cancelled' ? `${ROTA_SHIFT_STATUS_CLASSES.cancelled} opacity-60` : '';
  const useShiftColour = !cancelColour && !sickColour && colour;
  const colourClass = cancelColour || sickColour || (useShiftColour ? '' : deptColour);
  const lightText = useShiftColour ? shiftColourNeedsLightText(colour) : false;
  const colourStyle = useShiftColour
    ? {
        backgroundColor: colour,
        borderColor: getShiftColourLabel(colour) === 'White' ? 'var(--color-border-strong)' : colour,
      }
    : undefined;
  const isCouldntWork = shift.status === 'sick';

  return (
    <div
      ref={setNodeRef}
      style={{ ...colourStyle, transform: CSS.Translate.toString(transform), opacity: isDragging ? 0.3 : 1 }}
      className={`relative rounded-default ${isDraft ? 'border-2 border-dashed' : 'border'} ${colourClass} px-1.5 py-0.5 pr-6 text-xs shadow-xs cursor-grab active:cursor-grabbing select-none transition-[border-color,box-shadow,transform] hover:-translate-y-px hover:shadow-sm`}
      {...attributes}
      {...listeners}
      onClick={() => onSelect(shift)}
    >
      <ShiftAcceptanceIcon shift={shift} />
      {warning && (
        <p className="mb-1 w-fit rounded-default bg-warning-soft px-1 text-2xs font-bold uppercase text-warning-fg" title={warning}>
          Check hours<span className="sr-only">: {warning}</span>
        </p>
      )}
      {isDraft && (
        <p className={`mb-1 text-2xs font-bold uppercase leading-none ${lightText ? 'text-on-dark' : 'text-warning-fg'}`}>
          Unpublished
        </p>
      )}
      {shift.name && (
        <p className={`truncate font-semibold leading-tight ${lightText ? 'text-on-dark' : 'text-text-strong'}`}>{shift.name}</p>
      )}
      {isCouldntWork ? (
        <p className="truncate font-medium leading-tight text-danger-fg">Couldn&apos;t Work</p>
      ) : (
        <p className={`truncate font-medium leading-tight ${lightText ? 'text-on-dark' : 'text-text'}`}>
          {formatTime12Hour(shift.start_time)}–{formatTime12Hour(shift.end_time)}{shift.is_overnight ? '+' : ''}{' '}
          <span className={`font-normal ${lightText ? 'text-on-dark-muted' : 'text-text-muted'}`}>{ph.toFixed(1)}h{shift.status !== 'scheduled' ? ` · ${shift.status}` : ''}</span>
        </p>
      )}
    </div>
  );
});

// Shift block displayed in DragOverlay (no interaction)
function ShiftBlockOverlay({ shift, colour, isDraft }: { shift: RotaShift; colour: string | null; isDraft: boolean }) {
  const ph = calculatePaidHours(shift.start_time, shift.end_time, shift.unpaid_break_minutes, shift.is_overnight);
  const deptColour = rotaDepartmentClasses(shift.department);
  const lightText = shiftColourNeedsLightText(colour);
  const colourStyle = colour
    ? {
        backgroundColor: colour,
        borderColor: getShiftColourLabel(colour) === 'White' ? 'var(--color-border-strong)' : colour,
      }
    : undefined;
  return (
    <div style={colourStyle} className={`relative w-32 rounded-default ${isDraft ? 'border-2 border-dashed' : 'border'} ${colour ? '' : deptColour} px-1.5 py-0.5 pr-6 text-xs shadow-lg opacity-95`}>
      <ShiftAcceptanceIcon shift={shift} />
      {isDraft && (
        <p className={`mb-1 text-2xs font-bold uppercase leading-none ${lightText ? 'text-on-dark' : 'text-warning-fg'}`}>Unpublished</p>
      )}
      {shift.name && <p className={`font-semibold truncate ${lightText ? 'text-on-dark' : 'text-text-strong'}`}>{shift.name}</p>}
      <p className={`font-medium truncate ${lightText ? 'text-on-dark' : 'text-text'}`}>
        {formatTime12Hour(shift.start_time)}–{formatTime12Hour(shift.end_time)}{' '}
        <span className={`font-normal ${lightText ? 'text-on-dark-muted' : 'text-text-muted'}`}>{ph.toFixed(1)}h</span>
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Droppable grid cell
// ---------------------------------------------------------------------------

// Colours come from the shared rota map (src/lib/rota/status-ui.ts), so this grid, the hours
// report, payroll and the staff portal agree. The cell takes the soft tint and the label a
// bordered chip. A rejected shift is a dashed danger outline on an untinted cell, so it never
// reads as the same thing as a Couldn't Work shift.
//
// Raw <button>s inside the grid cells are deliberate. They are the tinted status chips and the
// 12px cell shortcuts of a dense seven-column grid, where the DS Button's fixed heights and its
// 44px touch floor on phones would push every row open.
//
// The leave chip says LEAVE, not HOLIDAY: the leave days here carry no type, and some are days
// someone cannot work, which are not holiday. The detail modal the chip opens names the type.
const LEAVE_STYLES = {
  approved: { bg: 'bg-success-soft', pill: `border ${ROTA_HOLIDAY_CLASSES.approved}`, label: 'LEAVE' },
  pending:  { bg: 'bg-warning-soft', pill: `border ${ROTA_HOLIDAY_CLASSES.pending}`,  label: 'LEAVE – PENDING' },
};

const COULDNT_WORK_STYLE = {
  bg: 'bg-danger-soft',
  pill: `border ${ROTA_SHIFT_STATUS_CLASSES.sick}`,
  label: "COULDN'T WORK",
};

const REJECTED_SHIFT_STYLE = {
  bg: 'bg-surface',
  pill: ROTA_SHIFT_STATUS_CLASSES.rejected,
  label: 'REJECTED',
};

const CouldntWorkBlock = memo(function CouldntWorkBlock({
  shift,
  onSelect,
}: {
  shift: RotaShift;
  onSelect: (shift: RotaShift) => void;
}) {
  return (
    <div className="mb-1">
      {/* A status chip in a grid cell (see the note above LEAVE_STYLES). */}
      <button
        type="button"
        onClick={event => { event.stopPropagation(); onSelect(shift); }}
        className={`w-full rounded-default px-1.5 py-0.5 text-center text-2xs font-semibold leading-tight transition-opacity hover:opacity-75 focus-visible:outline-hidden focus-visible:shadow-ring ${COULDNT_WORK_STYLE.pill}`}
        title="View Couldn't Work details"
      >
        {COULDNT_WORK_STYLE.label}
      </button>
      {shift.sick_reason && (
        <p className="mt-0.5 whitespace-normal break-words text-2xs leading-tight text-danger-fg">
          {shift.sick_reason}
        </p>
      )}
    </div>
  );
});

const RejectedShiftBlock = memo(function RejectedShiftBlock({
  rejection,
  matchingShift,
  onSelect,
}: {
  rejection: RejectedShiftRecord;
  /** The live shift the rejection was for, when it still exists. */
  matchingShift: RotaShift | null;
  onSelect: (shift: RotaShift) => void;
}) {
  const onClick = matchingShift ? () => onSelect(matchingShift) : undefined;
  const content = (
    <>
      <span>{REJECTED_SHIFT_STYLE.label}</span>
      <span className="block font-normal">
        {formatTime12Hour(rejection.start_time)}–{formatTime12Hour(rejection.end_time)}
        {rejection.is_overnight ? '+' : ''}
      </span>
    </>
  );

  return (
    <div className="mb-1">
      {onClick ? (
        // A status chip in a grid cell (see the note above LEAVE_STYLES).
        <button
          type="button"
          onClick={event => { event.stopPropagation(); onClick(); }}
          className={`w-full rounded-default px-1.5 py-0.5 text-center text-2xs font-semibold leading-tight transition-opacity hover:opacity-75 focus-visible:outline-hidden focus-visible:shadow-ring ${REJECTED_SHIFT_STYLE.pill}`}
          title="View rejected shift details"
        >
          {content}
        </button>
      ) : (
        <span className={`block w-full rounded-default px-1.5 py-0.5 text-center text-2xs font-semibold leading-tight ${REJECTED_SHIFT_STYLE.pill}`}>
          {content}
        </span>
      )}
      {rejection.rejection_note && (
        <p className="mt-0.5 whitespace-normal break-words text-2xs leading-tight text-danger-fg">
          {rejection.rejection_note}
        </p>
      )}
    </div>
  );
});

function DroppableCell({
  employeeId,
  date,
  children,
  leaveStatus,
  hasCouldntWork,
  hasRejectedShift,
  disabled,
  onAdd,
  onBookHoliday,
  onMarkSick,
  onLeaveClick,
}: {
  employeeId: string;
  date: string;
  children: React.ReactNode;
  leaveStatus?: 'approved' | 'pending';
  hasCouldntWork?: boolean;
  hasRejectedShift?: boolean;
  disabled: boolean;
  onAdd?: () => void;
  onBookHoliday?: () => void;
  onMarkSick?: () => void;
  onLeaveClick?: () => void;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `cell:${employeeId}:${date}`,
    disabled,
  });

  const today = isToday(date);
  const leaveStyle = leaveStatus ? LEAVE_STYLES[leaveStatus] : null;
  const couldntWorkStyle = hasCouldntWork ? COULDNT_WORK_STYLE : null;
  const rejectedShiftStyle = hasRejectedShift ? REJECTED_SHIFT_STYLE : null;
  const baseClass = 'group/cell relative min-h-11 border-r border-border/80 bg-surface px-1 py-0.5 transition-colors';
  const overClass = isOver && !disabled ? 'bg-primary-soft ring-1 ring-inset ring-primary/25' : today ? 'bg-primary-soft/45' : '';

  return (
    <div ref={setNodeRef} className={`${baseClass} ${overClass || (leaveStyle?.bg ?? couldntWorkStyle?.bg ?? rejectedShiftStyle?.bg ?? '')}`}>
      {leaveStyle && (
        <div className="mb-1">
          {onLeaveClick ? (
            // A status chip in a grid cell (see the note above LEAVE_STYLES).
            <button
              type="button"
              onClick={e => { e.stopPropagation(); onLeaveClick(); }}
              className={`w-full rounded-default px-1.5 py-0.5 text-center text-2xs font-semibold leading-tight transition-opacity hover:opacity-75 focus-visible:outline-hidden focus-visible:shadow-ring ${leaveStyle.pill}`}
              title="View leave details"
            >
              {leaveStyle.label}
            </button>
          ) : (
            <span className={`inline-block w-full rounded-default px-1.5 py-0.5 text-center text-2xs font-semibold leading-tight ${leaveStyle.pill}`}>
              {leaveStyle.label}
            </span>
          )}
        </div>
      )}
      <div className="relative z-10 space-y-0.5">{children}</div>
      {/* The cell's 12px shortcuts (see the note above LEAVE_STYLES). */}
      {(onAdd || onBookHoliday || onMarkSick) && (
        <div className="absolute bottom-1 right-1 z-20 flex items-center gap-0.5 opacity-0 transition-opacity group-hover/cell:opacity-100 group-focus-within/cell:opacity-100">
          {onMarkSick && (
            <button
              type="button"
              onClick={e => { e.stopPropagation(); onMarkSick(); }}
              className="rounded-default border border-border bg-surface p-0.5 text-text-subtle shadow-xs hover:bg-danger-soft hover:text-danger-fg focus-visible:outline-hidden focus-visible:shadow-ring"
              title="Mark as Couldn't Work"
              aria-label="Mark as Couldn't Work"
            >
              <Icon name="alertTriangle" size={12} className="block" />
            </button>
          )}
          {onBookHoliday && (
            <button
              type="button"
              onClick={e => { e.stopPropagation(); onBookHoliday(); }}
              className="rounded-default border border-border bg-surface p-0.5 text-text-subtle shadow-xs hover:bg-success-soft hover:text-success-fg focus-visible:outline-hidden focus-visible:shadow-ring"
              title="Book holiday"
              aria-label="Book holiday"
            >
              <Icon name="calendar" size={12} className="block" />
            </button>
          )}
          {onAdd && (
            <button
              type="button"
              onClick={e => { e.stopPropagation(); onAdd(); }}
              className="rounded-default border border-border bg-surface p-0.5 text-text-subtle shadow-xs hover:bg-surface-hover hover:text-text focus-visible:outline-hidden focus-visible:shadow-ring"
              title="Add shift"
              aria-label="Add shift"
            >
              <Icon name="plus" size={12} className="block" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Memoised day cells
// ---------------------------------------------------------------------------

// Shared empty arrays so every empty cell gets the same reference and memo holds.
const NO_SHIFTS: RotaShift[] = [];
const NO_REJECTIONS: RejectedShiftRecord[] = [];
const NO_WARNINGS: WorkingTimeWarning[] = [];

function cellKey(employeeId: string, date: string): string {
  return `${employeeId}|${date}`;
}

type CellActions = {
  onSelectShift: (shift: RotaShift) => void;
  onAddShift: (employeeId: string, date: string) => void;
  onBookHoliday: (employeeId: string, date: string) => void;
  onMarkSick: (target: CouldntWorkTarget) => void;
  onOpenLeave: (requestId: string, employeeName: string) => void;
};

/**
 * One employee's day. Every prop is either a primitive, an array taken from a
 * memoised lookup (the same reference until that cell's shifts change), or a stable
 * callback, so React.memo skips every cell that did not change: dragging a shift or
 * opening a modal no longer re-renders the whole grid.
 */
const EmployeeDayCell = memo(function EmployeeDayCell({
  employeeId,
  employeeName,
  date,
  cellShifts,
  rejections,
  leaveStatus,
  leaveRequestId,
  shiftById,
  canEdit,
  canCreateLeave,
  canViewLeave,
  isPending,
  shiftColour,
  isShiftUnpublished,
  warningTextByShiftId,
  actions,
}: {
  employeeId: string;
  employeeName: string;
  date: string;
  cellShifts: RotaShift[];
  rejections: RejectedShiftRecord[];
  leaveStatus?: 'approved' | 'pending';
  leaveRequestId?: string;
  shiftById: Map<string, RotaShift>;
  canEdit: boolean;
  canCreateLeave: boolean;
  canViewLeave: boolean;
  isPending: boolean;
  shiftColour: (shift: RotaShift) => string | null;
  isShiftUnpublished: (shift: RotaShift) => boolean;
  warningTextByShiftId: Map<string, string>;
  actions: CellActions;
}) {
  const couldntWorkShifts = cellShifts.filter(s => s.status === 'sick' && !s.is_open_shift);
  const workedShifts = cellShifts.filter(s => s.status !== 'sick');
  const sickCandidate =
    cellShifts.find(s => s.status === 'scheduled' && !s.is_open_shift) ??
    cellShifts.find(s => s.status === 'sick' && !s.is_open_shift) ??
    null;

  return (
    <DroppableCell
      employeeId={employeeId}
      date={date}
      leaveStatus={leaveStatus}
      hasCouldntWork={couldntWorkShifts.length > 0}
      hasRejectedShift={rejections.length > 0}
      disabled={!canEdit || isPending}
      onAdd={canEdit && !isPending ? () => actions.onAddShift(employeeId, date) : undefined}
      onBookHoliday={canCreateLeave && !isPending ? () => actions.onBookHoliday(employeeId, date) : undefined}
      onMarkSick={canEdit && !isPending ? () => actions.onMarkSick({ shift: sickCandidate, employeeId, date }) : undefined}
      onLeaveClick={canViewLeave && leaveRequestId ? () => actions.onOpenLeave(leaveRequestId, employeeName) : undefined}
    >
      {couldntWorkShifts.map(s => (
        <CouldntWorkBlock key={s.id} shift={s} onSelect={actions.onSelectShift} />
      ))}
      {rejections.map(rejection => (
        <RejectedShiftBlock
          key={rejection.id}
          rejection={rejection}
          matchingShift={(rejection.shift_id && shiftById.get(rejection.shift_id)) || null}
          onSelect={actions.onSelectShift}
        />
      ))}
      {workedShifts.map(s => (
        <DraggableShiftBlock
          key={s.id}
          shift={s}
          colour={shiftColour(s)}
          disabled={!canEdit || isPending || s.status !== 'scheduled'}
          isDraft={isShiftUnpublished(s)}
          warning={warningTextByShiftId.get(s.id)}
          onSelect={actions.onSelectShift}
        />
      ))}
    </DroppableCell>
  );
});

/** One day of the open shifts row; memoised like EmployeeDayCell. */
const OpenShiftDayCell = memo(function OpenShiftDayCell({
  employeeId,
  date,
  cellShifts,
  canEdit,
  isPending,
  shiftColour,
  isShiftUnpublished,
  actions,
}: {
  employeeId: string;
  date: string;
  cellShifts: RotaShift[];
  canEdit: boolean;
  isPending: boolean;
  shiftColour: (shift: RotaShift) => string | null;
  isShiftUnpublished: (shift: RotaShift) => boolean;
  actions: CellActions;
}) {
  return (
    <DroppableCell
      employeeId={employeeId}
      date={date}
      disabled={!canEdit || isPending}
      onAdd={canEdit && !isPending ? () => actions.onAddShift(employeeId, date) : undefined}
    >
      {cellShifts.map(s => (
        <DraggableShiftBlock
          key={s.id}
          shift={s}
          colour={shiftColour(s)}
          disabled={!canEdit || isPending}
          isDraft={isShiftUnpublished(s)}
          onSelect={actions.onSelectShift}
        />
      ))}
    </DroppableCell>
  );
});

// ---------------------------------------------------------------------------
// Main RotaGrid component
// ---------------------------------------------------------------------------

export default function RotaGrid({
  week,
  shifts: initialShifts,
  publishedShifts,
  employees,
  templates,
  leaveDays,
  weekStart,
  days,
  canEdit,
  canViewLeave,
  canCreateLeave,
  canEditLeave,
  departments,
  dayInfo,
  openingExceptions = {},
  periodSummary,
  canViewSpend,
  canViewSalesTargets,
  canEditSalesTargets,
  openShiftRequests = [],
  selectedShiftId,
  rejectedShifts = NO_REJECTIONS,
  workingTimeWarnings = NO_WARNINGS,
}: RotaGridProps) {
  const router = useRouter();
  const [shifts, setShifts] = useState<RotaShift[]>(initialShifts);
  const [activeLeaveDays, setActiveLeaveDays] = useState<LeaveDayWithRequest[]>(leaveDays);
  const [activeItem, setActiveItem] = useState<ActiveItem | null>(null);
  const [selectedShift, setSelectedShift] = useState<RotaShift | null>(null);
  const [createTarget, setCreateTarget] = useState<{ employeeId: string; date: string } | null>(null);
  const [holidayTarget, setHolidayTarget] = useState<{ employeeId: string; date: string } | null>(null);
  const [sickTarget, setSickTarget] = useState<CouldntWorkTarget | null>(null);
  const [dndPending, startDndTransition] = useTransition();
  const [navPending, startNavTransition] = useTransition();
  const [targetSavePending, startTargetSaveTransition] = useTransition();
  const [holidayDetailTarget, setHolidayDetailTarget] = useState<{ requestId: string; employeeName: string } | null>(null);
  const [editingTarget, setEditingTarget] = useState<{ date: string; amount: string; reason: string } | null>(null);

  useEffect(() => {
    setShifts(initialShifts);
  }, [initialShifts]);

  useEffect(() => {
    if (!selectedShiftId) return;
    const shift = shifts.find(item => item.id === selectedShiftId);
    if (shift) setSelectedShift(shift);
  }, [selectedShiftId, shifts]);

  useEffect(() => {
    setActiveLeaveDays(leaveDays);
  }, [leaveDays]);

  const navigateToWeek = useCallback((week: string) => {
    startNavTransition(() => { router.push(`/rota?week=${week}`); });
  }, [router]);

  // Adjacent weeks are deliberately not prefetched: each prefetch was a full server render of
  // that week (and, for an editor, created its rota_weeks row), so one view cost three renders.
  // A week's row is now created when somebody first opens it.

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Build lookup maps keyed by "employeeId:date"
  const leaveMap = useMemo(
    () =>
      new Map<string, 'approved' | 'pending'>(
        activeLeaveDays
          .filter(l => l.status !== 'declined')
          .map(l => [`${l.employee_id}:${l.leave_date}`, l.status as 'approved' | 'pending']),
      ),
    [activeLeaveDays],
  );

  // Full leave day object lookup (for opening the detail modal)
  const leaveDayMap = useMemo(
    () =>
      new Map<string, LeaveDayWithRequest>(
        activeLeaveDays
          .filter(l => l.status !== 'declined')
          .map(l => [`${l.employee_id}:${l.leave_date}`, l]),
      ),
    [activeLeaveDays],
  );

  const employeeNameById = useMemo(
    () => new Map(employees.map(emp => [emp.employee_id, empDisplayName(emp)])),
    [employees],
  );
  const employeeNameRecord = useMemo(
    () => Object.fromEntries(employeeNameById),
    [employeeNameById],
  );
  const warningTextByShiftId = useMemo(() => {
    const map = new Map<string, string>();
    for (const warning of workingTimeWarnings) {
      for (const id of warning.shiftIds) {
        const existing = map.get(id);
        map.set(id, existing ? `${existing} ${warning.message}` : warning.message);
      }
    }
    return map;
  }, [workingTimeWarnings]);
  const publishedShiftById = useMemo(
    () => new Map(publishedShifts.map(shift => [shift.id, shift])),
    [publishedShifts],
  );
  const isShiftUnpublished = useCallback(
    (shift: RotaShift) => shiftIsUnpublished(shift, week, publishedShiftById),
    [week, publishedShiftById],
  );

  // Separate open shifts from employee shifts
  const openShifts = useMemo(() => shifts.filter(s => s.is_open_shift), [shifts]);

  // One pass over the week builds every cell's list, instead of each of the
  // (employees x 7) cells filtering every shift on every render.
  const shiftsByCell = useMemo(() => {
    const map = new Map<string, RotaShift[]>();
    for (const shift of shifts) {
      if (!shift.employee_id) continue;
      const key = cellKey(shift.employee_id, shift.shift_date);
      const list = map.get(key);
      if (list) list.push(shift);
      else map.set(key, [shift]);
    }
    return map;
  }, [shifts]);
  const openShiftsByDate = useMemo(() => {
    const map = new Map<string, RotaShift[]>();
    for (const shift of openShifts) {
      const list = map.get(shift.shift_date);
      if (list) list.push(shift);
      else map.set(shift.shift_date, [shift]);
    }
    return map;
  }, [openShifts]);
  const rejectionsByCell = useMemo(() => {
    const map = new Map<string, RejectedShiftRecord[]>();
    for (const rejection of rejectedShifts) {
      if (!rejection.employee_id) continue;
      const key = cellKey(rejection.employee_id, rejection.shift_date);
      const list = map.get(key);
      if (list) list.push(rejection);
      else map.set(key, [rejection]);
    }
    return map;
  }, [rejectedShifts]);
  const shiftById = useMemo(() => new Map(shifts.map(shift => [shift.id, shift])), [shifts]);

  // Stable cell actions: state setters never change, so this object is made once.
  const cellActions = useMemo<CellActions>(() => ({
    onSelectShift: shift => setSelectedShift(shift),
    onAddShift: (employeeId, date) => setCreateTarget({ employeeId, date }),
    onBookHoliday: (employeeId, date) => setHolidayTarget({ employeeId, date }),
    onMarkSick: target => setSickTarget(target),
    onOpenLeave: (requestId, employeeName) => setHolidayDetailTarget({ requestId, employeeName }),
  }), []);
  const activeShifts = useMemo(() => shifts.filter(countsTowardHours), [shifts]);
  const totalScheduledHours = useMemo(
    () => activeShifts.reduce((sum, s) => sum + calculatePaidHours(s.start_time, s.end_time, s.unpaid_break_minutes, s.is_overnight), 0),
    [activeShifts],
  );
  const scheduledEmployeeCount = useMemo(
    () => new Set(activeShifts.filter(s => !s.is_open_shift && s.employee_id).map(s => s.employee_id)).size,
    [activeShifts],
  );
  const unpublishedShiftCount = useMemo(
    () => shifts.filter(isShiftUnpublished).length,
    [shifts, isShiftUnpublished],
  );
  // Shifts deleted since the last publish. The per-shift diff above only sees live
  // rows, so it is blind to deletions, so surface them explicitly so a "Published with
  // changes" week always shows what actually needs republishing.
  const removedShifts = useMemo(
    () => getRemovedPublishedShifts(shifts, week, publishedShifts),
    [shifts, week, publishedShifts],
  );
  const hasPendingChanges = unpublishedShiftCount > 0 || removedShifts.length > 0;
  const publishStatusDetail = useMemo(() => {
    const parts: string[] = [];
    if (unpublishedShiftCount > 0) parts.push(`${unpublishedShiftCount} unpublished`);
    if (removedShifts.length > 0) parts.push(`${removedShifts.length} removed`);
    return parts.length > 0 ? parts.join(' · ') : 'No unpublished';
  }, [unpublishedShiftCount, removedShifts.length]);

  // DnD handlers
  const handleDragStart = useCallback((event: DragStartEvent) => {
    setActiveItem(event.active.data.current as ActiveItem);
  }, []);

  const OPEN_ROW_ID = '__open__';

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    setActiveItem(null);
    const { active, over } = event;
    if (!over) return;

    const overId = over.id as string;
    if (!overId.startsWith('cell:')) return;
    const parts = overId.split(':');
    const empId = parts[1];
    const date = parts[2];
    const isOpenRow = empId === OPEN_ROW_ID;

    const data = active.data.current as ActiveItem;

    if (data.type === 'shift') {
      const s = data.shift;
      // No-op if dropped onto the same cell
      if (!isOpenRow && s.employee_id === empId && s.shift_date === date) return;
      if (isOpenRow && s.is_open_shift && s.shift_date === date) return;

      startDndTransition(async () => {
        const targetEmpId = isOpenRow ? null : empId;
        // Refused if another manager has changed this shift since the grid loaded it.
        const result = await moveShift(s.id, targetEmpId, date, { expectedUpdatedAt: s.updated_at ?? null });
        if (!result.success) {
          toast.error(result.error);
          // The grid may be out of date (another manager's change); pull the latest.
          router.refresh();
          return;
        }
        setShifts(prev => prev.map(sh => sh.id === s.id ? result.data : sh));
        router.refresh();
        if (isOpenRow) {
          toast.success('Shift moved to open');
        } else if (leaveMap.has(`${empId}:${date}`)) {
          toast.warning('Employee has approved leave on this date');
        } else {
          toast.success('Shift moved');
        }
      });
    }
  }, [leaveMap, router]);

  const hasScheduledTemplates = useMemo(
    () => templates.some(t => t.day_of_week !== null),
    [templates],
  );

  const hasAnyActiveTemplate = useMemo(
    () => templates.some(t => t.is_active),
    [templates],
  );

  const [showAddShifts, setShowAddShifts] = useState(false);

  const templateById = useMemo(
    () => new Map(templates.map(template => [template.id, template])),
    [templates],
  );
  // The one colour rule, shared with the printed rota so screen and paper agree.
  const shiftColour = useCallback(
    (shift: RotaShift): string | null =>
      resolveShiftColour(shift, shift.template_id ? templateById.get(shift.template_id) : null),
    [templateById],
  );

  // Pre-compute hours per employee so empWeekHours isn't called N times per render
  const empHoursMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const emp of employees) {
      map.set(emp.employee_id, empWeekHours(emp.employee_id, shifts));
    }
    return map;
  }, [employees, shifts]);

  const employeeGroups = useMemo(() => {
    const groups = new Map<string, RotaEmployee[]>();
    for (const emp of employees) {
      const role = employeeRole(emp);
      const current = groups.get(role) ?? [];
      current.push(emp);
      groups.set(role, current);
    }
    return Array.from(groups.entries())
      .map(([role, groupEmployees]) => ({ role, employees: groupEmployees }))
      .sort((a, b) => {
        if (a.role === 'No role') return 1;
        if (b.role === 'No role') return -1;
        return a.role.localeCompare(b.role);
      });
  }, [employees]);

  const handleApplyTemplates = () => {
    startDndTransition(async () => {
      const result = await autoPopulateWeekFromTemplates(week.id);
      if (!result.success) { toast.error(result.error); return; }
      if (result.created === 0) {
        toast.info('All scheduled shifts already exist for this week');
      } else {
        setShifts(prev => [...prev, ...result.shifts]);
        router.refresh();
        // Say when a name was dropped: the shift still landed, but as an open
        // shift, and a manager needs to know there is cover to fill.
        const parts = [`${result.created} shift${result.created !== 1 ? 's' : ''} added from templates`];
        if (result.opened > 0) {
          parts.push(`${result.opened} left open, staff on leave`);
        }
        toast.success(parts.join(' · '));
      }
    });
  };

  const handleShiftUpdated = (updated: RotaShift) => {
    setShifts(prev => prev.map(s => s.id === updated.id ? updated : s));
    setSelectedShift(current => current?.id === updated.id ? updated : current);
    router.refresh();
  };

  const handleShiftDeleted = (shiftId: string) => {
    setShifts(prev => prev.filter(s => s.id !== shiftId));
    setSelectedShift(null);
    router.refresh();
  };

  const startTargetEdit = (date: string) => {
    const dayTotal = periodSummary?.dayTotals[date];
    setEditingTarget({
      date,
      amount: dayTotal?.salesTarget !== null && dayTotal?.salesTarget !== undefined ? String(dayTotal.salesTarget) : '',
      reason: dayTotal?.salesTargetReason ?? '',
    });
  };

  const saveTargetEdit = () => {
    if (!editingTarget || !periodSummary?.site) return;
    const amount = Number(editingTarget.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      toast.error('Enter a valid sales target');
      return;
    }

    startTargetSaveTransition(async () => {
      const result = await upsertRotaSalesTargetOverride({
        siteId: periodSummary.site!.id,
        targetDate: editingTarget.date,
        targetAmount: amount,
        reason: editingTarget.reason.trim() || null,
      });
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      toast.success('Sales target updated');
      setEditingTarget(null);
      router.refresh();
    });
  };

  const isPending = dndPending;
  const renderDailyPlanningCell = (date: string) => {
    if (!periodSummary) return null;

    const total = periodSummary.dayTotals[date];
    const overTarget =
      total?.wagePercent !== null &&
      total?.wagePercent !== undefined &&
      total.wagePercent > periodSummary.weekTotals.targetPercent;
    const isEditing = editingTarget?.date === date;

    return (
      <div
        key={date}
        className={`mt-1 rounded-default border px-1 py-0.5 text-left text-2xs leading-tight ${
          LABOUR_SHARE_CELL_CLASSES[overTarget ? 'over' : 'within']
        }`}
      >
        {isEditing ? (
          <div className="space-y-0.5">
            {/* DS fields at the day header's compact size: the column is a seventh of the grid. */}
            <Input
              type="number"
              min="0"
              step="1"
              value={editingTarget.amount}
              onChange={e => setEditingTarget(current => current ? { ...current, amount: e.target.value } : current)}
              className="h-6 px-1 text-2xs"
              aria-label={`Sales target for ${date}`}
            />
            <Input
              type="text"
              value={editingTarget.reason}
              onChange={e => setEditingTarget(current => current ? { ...current, reason: e.target.value } : current)}
              placeholder="Reason"
              className="h-6 px-1 text-2xs"
              aria-label={`Sales target reason for ${date}`}
            />
            <div className="flex gap-1">
              <Button
                type="button"
                variant="primary"
                size="xs"
                onClick={saveTargetEdit}
                disabled={targetSavePending}
              >
                Save
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => setEditingTarget(null)}
                disabled={targetSavePending}
                aria-label="Cancel target edit"
                icon={<Icon name="x" size={12} />}
              />
            </div>
          </div>
        ) : (
          <div className="space-y-0.5">
            <div className="flex items-center justify-between gap-1">
              <span className="truncate">
                <span className="text-text-soft">{salesTargetLabel(total?.salesTargetSource)}</span>{' '}
                <strong className="text-text-strong">{canViewSalesTargets ? (total?.salesTargetSource === 'missing' ? 'Missing' : formatMoney(total?.salesTarget ?? null)) : 'Hidden'}</strong>
                {canViewSalesTargets && total?.salesTargetSource === 'override' && (
                  <span className="ml-1 font-medium text-primary">O</span>
                )}
              </span>
              {canEditSalesTargets && canViewSalesTargets && periodSummary.site && (
                // A 12px shortcut in the day header cell (see the note above LEAVE_STYLES).
                <button
                  type="button"
                  onClick={() => startTargetEdit(date)}
                  className="shrink-0 rounded-default p-0.5 text-text-subtle hover:bg-surface-hover hover:text-text focus-visible:outline-hidden focus-visible:shadow-ring"
                  title="Edit sales target"
                  aria-label="Edit sales target"
                >
                  <Icon name="edit" size={12} className="block" />
                </button>
              )}
            </div>
            <p className="truncate">
              <span className="text-text-soft">Payroll</span>{' '}
              <strong className="text-text-strong">{canViewSpend ? formatMoney(total?.estimatedCost ?? null) : 'Hidden'}</strong>
            </p>
            <p className={`truncate font-semibold ${LABOUR_SHARE_TEXT_CLASSES[overTarget ? 'over' : 'within']}`}>
              <span className="font-normal text-text-soft">%</span>{' '}
              {canViewSpend && canViewSalesTargets ? formatPercent(total?.wagePercent ?? null) : 'Hidden'}
            </p>
            {canViewSpend && (total?.uncostedShiftCount ?? 0) > 0 && (
              <p className="text-2xs text-warning-fg">{total.uncostedShiftCount} uncosted</p>
            )}
          </div>
        )}
      </div>
    );
  };

  const weekPublishState: RotaWeekPublishState = week.status === 'published'
    ? week.has_unpublished_changes ? 'published_with_changes' : 'published'
    : 'draft';
  const weekStatusLabel = ROTA_WEEK_PUBLISH_LABEL[weekPublishState];
  const weekStatusTone = ROTA_WEEK_PUBLISH_TONE[weekPublishState];
  const wagePercentOverTarget =
    periodSummary?.weekTotals.wagePercent !== null &&
    periodSummary?.weekTotals.wagePercent !== undefined &&
    periodSummary.weekTotals.wagePercent > periodSummary.weekTotals.targetPercent;
  const uncostedShiftCount = periodSummary?.weekTotals.uncostedShiftCount ?? 0;

  // Only the days on screen, in day order, so the banner reads like the grid.
  const weekOpeningExceptions = useMemo(
    () => days.map(day => openingExceptions[day]).filter((entry): entry is RotaOpeningException => Boolean(entry)),
    [days, openingExceptions],
  );
  const openingExceptionTone: OpeningExceptionTone = weekOpeningExceptions.some(entry => entry.tone === 'danger')
    ? 'danger'
    : weekOpeningExceptions.some(entry => entry.tone === 'warning')
      ? 'warning'
      : 'info';

  const wageShareState = wagePercentOverTarget ? 'over' : 'within';
  // The wage share only means something, and only takes a colour, when this viewer can see it.
  const wageShareVisible = canViewSpend && canViewSalesTargets;
  const wagesTone = ROTA_WAGES_COSTING_TONE[uncostedShiftCount > 0 && canViewSpend ? 'uncosted' : 'costed'];
  const openShiftsTone = ROTA_OPEN_SHIFTS_TONE[openShifts.length > 0 ? 'some' : 'none'];

  return (
    <>
      <DndContext
        sensors={sensors}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
      >
          <Card className="min-w-0">
            <CardHeader
              title="Schedule"
              subtitle="Weekly assignments grouped by employee and day"
              action={
                <Badge tone={weekStatusTone} icon={<Icon name={ROTA_WEEK_PUBLISH_ICON[weekPublishState]} size={12} />}>
                  {weekStatusLabel}
                </Badge>
              }
            />
            <CardBody className="space-y-4 border-b border-border">
              {/* Week navigation filters the grid below, so it sits directly above it. */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    onClick={() => navigateToWeek(addWeeks(weekStart, -1))}
                    variant="ghost"
                    size="sm"
                    icon={<Icon name="chevronLeft" size={16} />}
                    aria-label="Previous week"
                    disabled={navPending}
                  />
                  <Button
                    type="button"
                    onClick={() => navigateToWeek(getTodayIsoDate())}
                    variant="secondary"
                    size="sm"
                    disabled={navPending}
                  >
                    Today
                  </Button>
                  <Button
                    type="button"
                    onClick={() => navigateToWeek(addWeeks(weekStart, 1))}
                    variant="ghost"
                    size="sm"
                    icon={<Icon name="chevronRight" size={16} />}
                    aria-label="Next week"
                    disabled={navPending}
                  />

                  <Input
                    type="date"
                    value={weekStart}
                    onChange={e => { if (e.target.value) navigateToWeek(e.target.value); }}
                    aria-label="Go to week"
                    className="h-btn-h-sm w-auto cursor-pointer text-xs"
                  />

                  <p className="ml-1 flex items-center gap-2 whitespace-nowrap text-base font-semibold text-text-strong">
                    {formatWeekRange(days)}
                    {navPending && <Spinner size="sm" />}
                    {navPending && <span className="sr-only" role="status">Loading the week</span>}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {canEdit && hasScheduledTemplates && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={handleApplyTemplates}
                      disabled={isPending}
                    >
                      Apply Templates
                    </Button>
                  )}
                  {canEdit && hasAnyActiveTemplate && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setShowAddShifts(true)}
                      disabled={isPending}
                    >
                      Add Shifts
                    </Button>
                  )}
                </div>
              </div>

              {weekOpeningExceptions.length > 0 && (
                <Alert
                  tone={openingExceptionTone}
                  role="status"
                  title={`Opening hours differ from the usual week on ${weekOpeningExceptions.length} day${weekOpeningExceptions.length === 1 ? '' : 's'}. Check shifts still match.`}
                >
                  <ul className="space-y-1">
                    {weekOpeningExceptions.map(entry => (
                      <li key={entry.date}>
                        <span className="font-semibold">{formatDayHeader(entry.date)}</span>
                        {': '}
                        {entry.details.join(' ')}
                        {entry.note ? (
                          <span className="italic">{entry.details.length > 0 ? ' ' : ''}{entry.note}</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </Alert>
              )}

              {canViewSpend && uncostedShiftCount > 0 && (
                <Alert tone="warning" role="status">
                  {uncostedShiftCount} visible shift{uncostedShiftCount === 1 ? '' : 's'} could not be costed because the shift is open or missing a rate.
                </Alert>
              )}

              {workingTimeWarnings.length > 0 && (
                <Alert
                  tone="warning"
                  role="status"
                  title={`${workingTimeWarnings.length} working hours warning${workingTimeWarnings.length === 1 ? '' : 's'} to check.`}
                >
                  <WorkingTimeWarningList warnings={workingTimeWarnings} employeeNameById={employeeNameById} />
                </Alert>
              )}

              {removedShifts.length > 0 && (
                <Alert
                  tone="warning"
                  role="status"
                  title={`${removedShifts.length} shift${removedShifts.length === 1 ? '' : 's'} removed since the rota was last published. Publish to update staff.`}
                >
                  <ul className="space-y-0.5">
                    {removedShifts.map(shift => {
                      const who = shift.is_open_shift
                        ? 'Open shift'
                        : shift.employee_id
                          ? employeeNameById.get(shift.employee_id) ?? 'Unknown staff member'
                          : 'Unassigned';
                      return (
                        <li key={shift.id} className="truncate">
                          {who}: {shift.name ? `${shift.name}, ` : ''}
                          {formatDayHeader(shift.shift_date)} {formatTime12Hour(shift.start_time)}–{formatTime12Hour(shift.end_time)}
                        </li>
                      );
                    })}
                  </ul>
                </Alert>
              )}
            </CardBody>
            <CardBody className="p-0">
            <div className="overflow-x-auto">
            <div className="min-w-[1040px]">
              {/* Header row */}
              <div className="flex border-b border-border bg-surface-2">
                <div className="sticky left-0 z-30 w-[260px] shrink-0 border-r border-border bg-surface-2 px-3 py-1 text-xs font-semibold text-text-muted">
                  Employee
                </div>
                <div className="flex-1 grid grid-cols-7">
                  {days.map(d => (
                    <div
                      key={d}
                      className={`border-r border-border px-2 py-1 text-center text-xs font-semibold last:border-r-0 ${
                        isToday(d) ? 'bg-primary-soft text-primary-soft-fg' : 'text-text-muted'
                      }`}
                    >
                      <span>{formatDayHeader(d)}</span>
                      {renderDailyPlanningCell(d)}
                    </div>
                  ))}
                </div>
              </div>

              {/* Opening-hours exception strip. Only rendered in weeks that have
                  one, so a normal week keeps the grid as short as it was. */}
              {weekOpeningExceptions.length > 0 && (
                <div className="flex border-b border-border bg-surface">
                  <div className="sticky left-0 z-20 flex w-[260px] shrink-0 items-center border-r border-border bg-surface px-4 py-1">
                    <span className="text-2xs font-semibold uppercase text-text-soft">Opening hours</span>
                  </div>
                  <div className="flex-1 grid grid-cols-7">
                    {days.map(d => {
                      const exception = openingExceptions[d];
                      return (
                        <div
                          key={d}
                          className={`min-h-[30px] border-r border-border px-2 py-1 last:border-r-0 ${isToday(d) ? 'bg-primary-soft/45' : ''}`}
                        >
                          {exception ? (
                            <div className="space-y-0.5">
                              {exception.chips.map((chip, i) => (
                                <span
                                  key={i}
                                  className={`block truncate rounded-default px-1 py-px text-2xs font-semibold leading-tight ${OPENING_EXCEPTION_CHIP_CLASSES[chip.tone]}`}
                                >
                                  {chip.label}
                                </span>
                              ))}
                              {exception.note && (
                                <p className="line-clamp-2 text-2xs leading-tight text-text-muted" title={exception.note}>
                                  {exception.note}
                                </p>
                              )}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Day info strip */}
              <div className="flex border-b border-border bg-surface">
                <div className="sticky left-0 z-20 flex w-[260px] shrink-0 items-center border-r border-border bg-surface px-4 py-1">
                  <span className="text-2xs font-semibold uppercase text-text-soft">Day notes</span>
                </div>
                <div className="flex-1 grid grid-cols-7">
                  {days.map(d => {
                    const info = dayInfo[d];
                    const hasAnything = info && (info.events.length > 0 || info.privateBookings.length > 0 || info.tableCovers > 0 || info.highChairs > 0 || info.outsideCovers > 0 || info.calendarNotes.length > 0);
                    return (
                      <div
                        key={d}
                        className={`min-h-[30px] border-r border-border px-2 py-1 last:border-r-0 ${isToday(d) ? 'bg-primary-soft/45' : ''}`}
                      >
                        {hasAnything ? (
                          <div className="space-y-px">
                            {info.calendarNotes.map((n, i) => (
                              <div key={i} className="flex items-center gap-0.5 min-w-0">
                                <span className={`mt-px ${ROTA_CALENDAR_NOTE_CLASSES.swatch}`} style={{ backgroundColor: n.color }} />
                                <span className={`text-2xs leading-tight truncate font-medium ${ROTA_CALENDAR_NOTE_CLASSES.text}`}>{n.title}</span>
                              </div>
                            ))}
                            {info.events.map((e, i) => (
                              <div key={i} className="flex items-center gap-0.5 min-w-0">
                                <span className={`shrink-0 w-1 h-1 rounded-full mt-px ${ROTA_DAY_INFO_CLASSES.event.dot}`} />
                                <span className={`text-2xs leading-tight truncate ${ROTA_DAY_INFO_CLASSES.event.text}`}>{e.name}</span>
                              </div>
                            ))}
                            {info.privateBookings.map((pb, i) => (
                              <div key={i} className="flex items-center gap-0.5 min-w-0">
                                <span className={`shrink-0 w-1 h-1 rounded-full mt-px ${ROTA_DAY_INFO_CLASSES.private_booking.dot}`} />
                                <span className={`text-2xs leading-tight truncate ${ROTA_DAY_INFO_CLASSES.private_booking.text}`}>{pb.customer_name}{pb.guest_count > 0 ? ` ·${pb.guest_count}` : ''}</span>
                              </div>
                            ))}
                            {info.tableCovers > 0 && (
                              <div className="flex items-center gap-0.5">
                                <span className={`shrink-0 w-1 h-1 rounded-full mt-px ${ROTA_DAY_INFO_CLASSES.covers.dot}`} />
                                <span className={`text-2xs leading-tight ${ROTA_DAY_INFO_CLASSES.covers.text}`}>{info.tableCovers} covers{info.outsideCovers > 0 ? ` (${info.outsideCovers} outside)` : ''}</span>
                              </div>
                            )}
                            {info.highChairs > 0 && (
                              <div className="flex items-center gap-0.5">
                                <span className={`shrink-0 w-1 h-1 rounded-full mt-px ${ROTA_DAY_INFO_CLASSES.high_chairs.dot}`} />
                                <span className={`text-2xs leading-tight ${ROTA_DAY_INFO_CLASSES.high_chairs.text}`}>{info.highChairs} high chair{info.highChairs !== 1 ? 's' : ''}</span>
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Open shifts row */}
              <div className="flex border-b border-warning-border bg-warning-soft/70 transition-colors hover:bg-warning-soft">
                <div className="sticky left-0 z-20 flex w-[260px] shrink-0 flex-col justify-center border-r border-warning-border bg-warning-soft px-3 py-1">
                  <p className="text-xs font-semibold text-warning-fg leading-tight">Open shifts</p>
                  <p className="text-2xs text-warning-fg">Available to staff</p>
                </div>
                <div className="flex-1 grid grid-cols-7">
                  {days.map(d => (
                    <OpenShiftDayCell
                      key={d}
                      employeeId={OPEN_ROW_ID}
                      date={d}
                      cellShifts={openShiftsByDate.get(d) ?? NO_SHIFTS}
                      canEdit={canEdit}
                      isPending={isPending}
                      shiftColour={shiftColour}
                      isShiftUnpublished={isShiftUnpublished}
                      actions={cellActions}
                    />
                  ))}
                </div>
              </div>

              {/* Employee rows */}
              {employees.length === 0 ? (
                <Empty size="sm" icon="users" title="No active employees yet" />
              ) : (
                <>
                  {employeeGroups.map(group => {
                    const style = roleStyle(group.role);
                    return (
                      <div key={group.role}>
                        <div className={`flex border-b ${style.header}`}>
                          <div className={`sticky left-0 z-20 w-[260px] shrink-0 border-r px-4 py-1 ${style.header}`}>
                            <p className="truncate text-xs font-semibold leading-tight">
                              {group.role} <span className="text-2xs font-normal opacity-75">({group.employees.length})</span>
                            </p>
                          </div>
                          <div className="flex-1 grid grid-cols-7">
                            <div className="col-span-7 px-2 py-1 text-2xs opacity-70">Grouped by role</div>
                          </div>
                        </div>

                        {group.employees.map(emp => {
                          const weekHrs = empHoursMap.get(emp.employee_id) ?? 0;
                          const overWeekHours = emp.max_weekly_hours !== null && weekHrs > emp.max_weekly_hours;
                          const periodTotal = periodSummary?.employeeTotals[emp.employee_id];
                          const periodMax = periodMaxHours(emp, periodSummary?.payrollPeriod);
                          const periodRemaining = periodTotal && periodMax !== null ? Math.round((periodMax - periodTotal.periodHours) * 10) / 10 : null;
                          const overPeriodHours = periodRemaining !== null && periodRemaining < 0;
                          const periodUsedPercent = periodTotal && periodMax !== null && periodMax > 0
                            ? Math.min((periodTotal.periodHours / periodMax) * 100, 120)
                            : 0;
                          const capacity = rotaCapacityState(overPeriodHours, periodUsedPercent);
                          const empRole = employeeRole(emp);
                          const empStyle = roleStyle(empRole);

                          return (
                            <div key={emp.employee_id} className="flex border-b border-border bg-surface transition-colors hover:bg-surface-hover/70">
                              {/* Employee name column */}
                              <div className={`sticky left-0 z-20 flex w-[260px] shrink-0 flex-col justify-center border-r border-l-4 ${empStyle.stripe} border-r-border bg-surface px-3 py-0.5`}>
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <p className={`text-xs font-medium leading-tight truncate ${emp.is_active ? 'text-text-strong' : 'text-text-soft'}`}>
                                    {empDisplayName(emp)}
                                  </p>
                                  <span className={`shrink-0 rounded-default px-1.5 py-px text-2xs font-medium ${empStyle.chip}`}>
                                    {empRole}
                                  </span>
                                  {(emp.right_to_work_blocked || emp.right_to_work_warning) && (
                                    <Badge
                                      tone={emp.right_to_work_blocked ? 'danger' : 'warning'}
                                      title={emp.right_to_work_blocked
                                        ? 'No valid right to work check recorded. They cannot be given shifts or clock in until it is.'
                                        : 'No valid right to work check recorded. Record it on their employee page.'}
                                    >
                                      No RTW check
                                    </Badge>
                                  )}
                                </div>
                                <p className={`text-2xs truncate ${ROTA_HOURS_LIMIT_TEXT_CLASSES[overWeekHours || overPeriodHours ? 'over' : 'within']}`}>
                                  {emp.is_active ? (
                                    <>
                                      W {formatHours(weekHrs)}
                                      {emp.max_weekly_hours !== null ? ` / ${emp.max_weekly_hours}h` : ''}
                                      {overWeekHours ? ' !' : ''}
                                      {periodTotal && (
                                        <>
                                          {' · '}P {formatHours(periodTotal.periodHours)}
                                          {periodMax !== null ? ` / ${formatHours(periodMax)}` : ' / no max'}
                                          {periodRemaining !== null ? ` · ${periodRemaining >= 0 ? formatHours(periodRemaining) + ' left' : formatHours(Math.abs(periodRemaining)) + ' over'}` : ''}
                                        </>
                                      )}
                                    </>
                                  ) : 'Former'}
                                </p>
                                {periodTotal && (
                                  <div className="flex items-center gap-2">
                                    {periodMax !== null && (
                                      <div className="min-w-8 flex-1" title={`Payroll period hours: ${formatHours(periodTotal.periodHours)} of ${formatHours(periodMax)}`}>
                                        <ProgressBar
                                          value={periodUsedPercent}
                                          tone={ROTA_CAPACITY_BAR_TONE[capacity]}
                                          label={`Payroll period hours: ${formatHours(periodTotal.periodHours)} of ${formatHours(periodMax)}`}
                                          className="h-1"
                                        />
                                      </div>
                                    )}
                                    {canViewSpend && (
                                      <p className={`shrink-0 text-2xs ${ROTA_CAPACITY_TEXT_CLASSES[capacity]}`}>
                                        {formatMoney(periodTotal.estimatedCost)}
                                        {periodTotal.costStatus === 'partial' ? ' · partial rate' : ''}
                                        {periodTotal.costStatus === 'missing_rate' ? ' · missing rate' : ''}
                                        {periodTotal.costStatus === 'salaried' ? ' · salaried' : ''}
                                      </p>
                                    )}
                                  </div>
                                )}
                              </div>

                              {/* Day cells */}
                              <div className="flex-1 grid grid-cols-7">
                                {days.map(d => {
                                  const key = cellKey(emp.employee_id, d);
                                  return (
                                    <EmployeeDayCell
                                      key={d}
                                      employeeId={emp.employee_id}
                                      employeeName={employeeNameById.get(emp.employee_id) ?? empDisplayName(emp)}
                                      date={d}
                                      cellShifts={shiftsByCell.get(key) ?? NO_SHIFTS}
                                      rejections={rejectionsByCell.get(key) ?? NO_REJECTIONS}
                                      leaveStatus={leaveMap.get(`${emp.employee_id}:${d}`)}
                                      leaveRequestId={leaveDayMap.get(`${emp.employee_id}:${d}`)?.request_id}
                                      shiftById={shiftById}
                                      canEdit={canEdit}
                                      canCreateLeave={canCreateLeave}
                                      canViewLeave={canViewLeave}
                                      isPending={isPending}
                                      shiftColour={shiftColour}
                                      isShiftUnpublished={isShiftUnpublished}
                                      warningTextByShiftId={warningTextByShiftId}
                                      actions={cellActions}
                                    />
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
            </div>
            </CardBody>
          </Card>

        {/* Drag overlay */}
        <DragOverlay dropAnimation={null}>
          {activeItem?.type === 'shift' && (
            <ShiftBlockOverlay shift={activeItem.shift} colour={shiftColour(activeItem.shift)} isDraft={isShiftUnpublished(activeItem.shift)} />
          )}
        </DragOverlay>
      </DndContext>

      {/* Key to the grid */}
      <Card>
        <CardBody className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
          <span className="flex items-center gap-1.5">
            <span className={`inline-flex h-4 w-4 items-center justify-center rounded-full border ${ROTA_SHIFT_STATUS_CLASSES.pending}`}>
              <Icon name="clock" size={12} />
            </span>
            Waiting
          </span>
          <span className="flex items-center gap-1.5">
            <span className={`inline-flex h-4 w-4 items-center justify-center rounded-full border ${ROTA_SHIFT_STATUS_CLASSES.accepted}`}>
              <Icon name="check" size={12} />
            </span>
            Accepted
          </span>
          <span className="flex items-center gap-1.5">
            <span className={`relative inline-flex h-4 w-4 items-center justify-center rounded-full border ${ROTA_SHIFT_STATUS_CLASSES.auto_accepted}`}>
              <Icon name="check" size={12} />
              <span className="absolute -bottom-1 -right-1 flex h-2.5 min-w-2.5 items-center justify-center rounded-full bg-success text-2xs font-bold leading-none text-on-dark">A</span>
            </span>
            Auto accepted
          </span>
          <span className="flex items-center gap-1.5">
            <span className={`inline-flex h-4 w-4 items-center justify-center rounded-full ${ROTA_SHIFT_STATUS_CLASSES.rejected}`}>
              <Icon name="x" size={12} />
            </span>
            Rejected
          </span>
          <span className="flex items-center gap-1.5">
            <span className="flex -space-x-0.5">
              {SHIFT_TEMPLATE_COLOURS.map(option => (
                <span key={option.value} className="inline-block h-3 w-2 border border-border-strong" style={{ backgroundColor: option.value }} />
              ))}
            </span>
            Shift colour follows role and start time
          </span>
          <span className="flex items-center gap-1.5"><span className={`inline-block h-3 w-3 rounded-sm border ${ROTA_SHIFT_STATUS_CLASSES.sick}`} /> Couldn&apos;t Work</span>
          <span className="flex items-center gap-1.5"><span className={`inline-block h-3 w-3 rounded-sm ${ROTA_SHIFT_STATUS_CLASSES.rejected}`} /> Rejected shift</span>
          <span className="flex items-center gap-1.5"><span className={`inline-block h-3 w-3 rounded-sm border ${ROTA_HOLIDAY_CLASSES.approved}`} /> Leave approved</span>
          <span className="flex items-center gap-1.5"><span className={`inline-block h-3 w-3 rounded-sm border ${ROTA_HOLIDAY_CLASSES.pending}`} /> Leave pending</span>
          <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-sm border-2 border-dashed border-info-border bg-info-soft" /> Unpublished shift</span>
          <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-sm border-l-4 border-primary bg-primary-soft" /> Role grouping</span>
          <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-sm border border-danger-border bg-danger-soft" /> Wage % over target</span>
        </CardBody>
      </Card>

      {/* The week in figures, below the schedule so the grid sits at the top of the page. A figure that is good or bad news takes its tone's colour. */}
      <StatGrid columns={4}>
        <Stat
          label="Status"
          value={weekStatusLabel}
          hint={week.published_at ? formatDateInLondon(week.published_at, { day: '2-digit', month: '2-digit', year: 'numeric' }) : undefined}
          tone={ROTA_STAT_TONE[weekStatusTone]}
        />
        <Stat
          label="Hours"
          value={formatHours(totalScheduledHours)}
          hint={`${activeShifts.length} active shift${activeShifts.length === 1 ? '' : 's'}`}
        />
        <Stat
          label="Open"
          value={openShifts.length}
          hint={openShifts.length > 0 ? 'Available' : 'None'}
          tone={ROTA_STAT_TONE[openShiftsTone]}
        />
        <Stat
          label="People"
          value={`${scheduledEmployeeCount}/${employees.length}`}
          hint={publishStatusDetail}
          tone={hasPendingChanges ? ROTA_STAT_TONE[ROTA_WEEK_PUBLISH_TONE.unpublished_changes] : 'default'}
        />
        {periodSummary && (
          <Stat
            label="Wages"
            value={canViewSpend ? formatMoney(periodSummary.weekTotals.estimatedCost) : 'Hidden'}
            hint={canViewSpend ? `Incl. holiday pay · ${uncostedShiftCount} uncosted` : undefined}
            tone={ROTA_STAT_TONE[wagesTone]}
          />
        )}
        {periodSummary && (
          <Stat
            label="Target"
            value={canViewSalesTargets ? formatMoney(periodSummary.weekTotals.salesTarget) : 'Hidden'}
            hint={periodSummary.payrollPeriod.label}
          />
        )}
        {periodSummary && (
          <Stat
            label="Wage %"
            value={wageShareVisible ? formatPercent(periodSummary.weekTotals.wagePercent) : 'Hidden'}
            hint={wageShareVisible && periodSummary.weekTotals.wagePercent !== null
              ? `${LABOUR_SHARE_LABEL[wageShareState]}, limit ${periodSummary.weekTotals.targetPercent.toFixed(1)}%`
              : `Limit ${periodSummary.weekTotals.targetPercent.toFixed(1)}%`}
            tone={wageShareVisible && periodSummary.weekTotals.wagePercent !== null
              ? ROTA_STAT_TONE[LABOUR_SHARE_TONE[wageShareState]]
              : 'default'}
          />
        )}
      </StatGrid>

      {/* Shift detail modal */}
      {selectedShift && (
        <ShiftDetailModal
          shift={selectedShift}
          employee={employees.find(e => e.employee_id === selectedShift.employee_id)}
          acceptanceDeciderName={selectedShift.acceptance_decided_by ? empDisplayName(employees.find(e => e.employee_id === selectedShift.acceptance_decided_by) ?? { employee_id: '', first_name: null, last_name: null, preferred_name: null, job_title: null, max_weekly_hours: null, is_active: true }) : null}
          canEdit={canEdit}
          departments={departments}
          openShiftRequests={openShiftRequests.filter(request => request.shift_id === selectedShift.id)}
          auditValueLabels={employeeNameRecord}
          rejectionHistory={rejectedShifts.filter(rejection => rejection.shift_id === selectedShift.id)}
          rejectedEmployeeNames={employeeNameRecord}
          onClose={() => setSelectedShift(null)}
          onUpdated={handleShiftUpdated}
          onDeleted={handleShiftDeleted}
        />
      )}

      {/* Create shift modal */}
      {createTarget && (
        <CreateShiftModal
          weekId={week.id}
          employeeId={createTarget.employeeId}
          employeeName={createTarget.employeeId === OPEN_ROW_ID ? 'Open shift' : empDisplayName(employees.find(e => e.employee_id === createTarget.employeeId) ?? { employee_id: '', first_name: null, last_name: null, preferred_name: null, job_title: null, max_weekly_hours: null, is_active: true })}
          shiftDate={createTarget.date}
          departments={departments}
          onClose={() => setCreateTarget(null)}
          onCreated={(shift) => {
            const empId = shift.employee_id;
            const date = shift.shift_date;
            setShifts(prev => {
              if (empId) {
                const hasDuplicate = prev.some(sh => sh.employee_id === empId && sh.shift_date === date);
                if (hasDuplicate) toast.warning('Employee already has a shift on this date');
              }
              return [...prev, shift];
            });
            if (empId && leaveMap.has(`${empId}:${date}`)) {
              toast.warning('Employee has approved leave on this date');
            } else {
              toast.success(shift.is_open_shift ? 'Open shift added' : 'Shift created');
            }
            setCreateTarget(null);
            router.refresh();
          }}
        />
      )}

      {/* Book holiday modal */}
      {holidayTarget && (
        <BookHolidayModal
          employeeId={holidayTarget.employeeId}
          employeeName={empDisplayName(employees.find(e => e.employee_id === holidayTarget.employeeId) ?? { employee_id: '', first_name: null, last_name: null, preferred_name: null, job_title: null, max_weekly_hours: null, is_active: true })}
          initialDate={holidayTarget.date}
          onClose={() => setHolidayTarget(null)}
          onBooked={(days) => {
            setActiveLeaveDays(prev => [...prev, ...days]);
            setHolidayTarget(null);
          }}
        />
      )}

      {/* Mark as Couldn't Work modal */}
      {sickTarget && (
        <MarkSickModal
          shift={sickTarget.shift}
          weekId={week.id}
          employeeId={sickTarget.employeeId}
          shiftDate={sickTarget.date}
          employeeName={empDisplayName(employees.find(e => e.employee_id === sickTarget.employeeId) ?? { employee_id: '', first_name: null, last_name: null, preferred_name: null, job_title: null, max_weekly_hours: null, is_active: true })}
          onClose={() => setSickTarget(null)}
          onMarked={(updated) => {
            setShifts(prev => {
              const moved = prev.map(s => (
                s.employee_id === updated.employee_id &&
                s.shift_date === updated.shift_date &&
                s.status === 'scheduled' &&
                !s.is_open_shift
                  ? {
                      ...s,
                      employee_id: null,
                      is_open_shift: true,
                      reassigned_from_id: updated.employee_id,
                      reassignment_reason: updated.sick_reason ? `Couldn't Work: ${updated.sick_reason}` : "Couldn't Work",
                    }
                  : s
              ));
              return moved.some(s => s.id === updated.id)
                ? moved.map(s => s.id === updated.id ? updated : s)
                : [...moved, updated];
            });
            setSelectedShift(current => current?.id === updated.id ? updated : current);
            setSickTarget(null);
            router.refresh();
          }}
        />
      )}

      {/* Holiday detail modal */}
      {holidayDetailTarget && (
        <HolidayDetailModal
          requestId={holidayDetailTarget.requestId}
          employeeName={holidayDetailTarget.employeeName}
          canEdit={canEditLeave}
          onClose={() => setHolidayDetailTarget(null)}
          onDeleted={(requestId) => {
            setActiveLeaveDays(prev => prev.filter(l => l.request_id !== requestId));
          }}
          onUpdated={() => {
            router.refresh();
          }}
        />
      )}

      {/* Add shifts modal */}
      {showAddShifts && (
        <AddShiftsModal
          week={week}
          weekDates={days}
          templates={templates}
          existingShifts={shifts}
          employees={employees}
          leaveDays={activeLeaveDays}
          onClose={() => setShowAddShifts(false)}
          onShiftsAdded={(newShifts) => {
            setShifts(prev => [...prev, ...newShifts]);
            router.refresh();
          }}
        />
      )}
    </>
  );
}
