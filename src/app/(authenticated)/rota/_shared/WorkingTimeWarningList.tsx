import { formatDateInLondon } from '@/lib/dateUtils';
import type { WorkingTimeWarning } from '@/lib/rota/working-time';

interface WorkingTimeWarningListProps {
  warnings: WorkingTimeWarning[];
  employeeNameById: ReadonlyMap<string, string>;
}

/** One line per working-time warning: who, which day and what to check. */
export function WorkingTimeWarningList({ warnings, employeeNameById }: WorkingTimeWarningListProps): React.JSX.Element {
  return (
    <ul className="max-h-48 space-y-0.5 overflow-y-auto">
      {warnings.map((warning, index) => (
        <li key={`${warning.employeeId}-${warning.code}-${warning.date ?? 'week'}-${index}`}>
          <span className="font-semibold">
            {employeeNameById.get(warning.employeeId) ?? 'Unknown staff member'}
            {warning.youngWorker ? ' (under 18)' : ''}
            {', '}
            {warning.date
              ? formatDateInLondon(warning.date, { weekday: 'short', day: 'numeric', month: 'short' })
              : 'this week'}
            {': '}
          </span>
          {warning.message}
        </li>
      ))}
    </ul>
  );
}
