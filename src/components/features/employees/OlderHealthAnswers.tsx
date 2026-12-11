import type { EmployeeHealthRecord } from '@/types/database';
import { formatDateInLondon } from '@/lib/dateUtils';
import { HEALTH_QUESTIONS, OLDER_HEALTH_FIELDS, OLDER_HEALTH_HEADING, type HealthQuestionField } from '@/lib/employees/health-questions';
import { Card, CardBody, CardHeader, DescriptionList } from '@/ds';

/**
 * The answers to the previous, longer health form, read-only, for managers. They are never
 * deleted and the shorter form never overwrites them. Shown only where one was given: a "No" or
 * an empty box is what the old form saved by default, so it is not worth a screenful.
 */

type Answer = EmployeeHealthRecord[keyof EmployeeHealthRecord];

function isGiven(value: Answer | undefined): boolean {
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' && value.trim() !== '';
}

function display(field: HealthQuestionField, value: Answer | undefined): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (field === 'disability_reg_expiry_date' && typeof value === 'string') return formatDateInLondon(value);
  return typeof value === 'string' && value.trim() ? value : 'N/A';
}

/** The older answers a record holds, as label and value pairs. Empty when it holds none. */
export function olderHealthItems(record: EmployeeHealthRecord | null): Array<{ key: string; label: string; value: string }> {
  if (!record) return [];
  const row = record as unknown as Record<string, Answer | undefined>;
  return OLDER_HEALTH_FIELDS.filter((field) => isGiven(row[field])).map((field) => ({
    key: field,
    label: HEALTH_QUESTIONS[field],
    value: display(field, row[field]),
  }));
}

export default function OlderHealthAnswers({ healthRecord }: { healthRecord: EmployeeHealthRecord | null }) {
  const items = olderHealthItems(healthRecord);
  if (items.length === 0) return null;
  return (
    <Card>
      <CardHeader title={OLDER_HEALTH_HEADING} subtitle="Read only. These were given on the earlier, longer form and are kept as they were." />
      <CardBody>
        <DescriptionList items={items} />
      </CardBody>
    </Card>
  );
}
