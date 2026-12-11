'use client';

import type { EmployeeHealthRecord } from '@/types/database';
import { HEALTH_QUESTIONS } from '@/lib/employees/health-questions';
import OlderHealthAnswers from './OlderHealthAnswers';
import { Alert, Card, CardBody, CardHeader, DescriptionList, LinkButton } from '@/ds';

interface HealthRecordsTabProps {
  employeeId: string;
  healthRecord: EmployeeHealthRecord | null;
  canEdit: boolean;
  /** The record was withheld from this viewer. Without this, every question read as "No". */
  redacted?: boolean;
  /** Why the record could not be loaded. Shown instead of a page of "No" answers. */
  loadError?: string | null;
}

type DetailValue = string | undefined | null | boolean;

function displayValue(value: DetailValue): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return value || 'N/A';
}

export default function HealthRecordsTab({ employeeId, healthRecord, canEdit, redacted, loadError }: HealthRecordsTabProps) {
  const hasAllergies = Boolean(healthRecord?.has_allergies ?? healthRecord?.allergies)

  // Each label is the question the starter was asked in onboarding (health-questions.ts). Only
  // the current, shorter form is shown here; answers to the previous form are kept and shown
  // read-only below (OlderHealthAnswers).
  const details: Array<{ label: string; value: DetailValue }> = [
    { label: HEALTH_QUESTIONS.has_allergies, value: hasAllergies },
    { label: HEALTH_QUESTIONS.allergies, value: healthRecord?.allergies },
    { label: HEALTH_QUESTIONS.work_safety_notes, value: healthRecord?.work_safety_notes },
  ];

  const items = details.map((item) => ({
    key: item.label,
    label: item.label,
    value: displayValue(item.value),
  }));

  return (
    <div className="space-y-6">
    <Card>
      <CardHeader
        title="Confidential Health Records"
        subtitle="Confidential health and medical information"
        action={canEdit ? (
          <LinkButton href={`/employees/${employeeId}/edit?tab=health`} variant="secondary" size="sm">
            Edit
          </LinkButton>
        ) : undefined}
      />
      <CardBody>
        {redacted ? (
          <p className="text-sm text-text-muted">You do not have permission to see the health record.</p>
        ) : loadError ? (
          <Alert tone="danger" title="Could not load the health record">{loadError}</Alert>
        ) : !healthRecord ? (
          // No record at all is not a page of "No" answers.
          <p className="text-sm text-text-muted">No health information has been recorded yet.</p>
        ) : (
          <DescriptionList items={items} />
        )}
      </CardBody>
    </Card>
    {!redacted && !loadError ? <OlderHealthAnswers healthRecord={healthRecord} /> : null}
    </div>
  );
}
