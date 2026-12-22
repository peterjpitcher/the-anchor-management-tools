'use client';

import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent } from 'react';
import { upsertHealthRecord } from '@/app/actions/employeeActions';
import type { ActionFormState } from '@/types/actions';
import type { EmployeeHealthRecord } from '@/types/database';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card, CardBody, CardHeader, Checkbox, Field, FormFooter, Input, LinkButton, Textarea, toast } from '@/ds';
import { HEALTH_QUESTIONS } from '@/lib/employees/health-questions';
import OlderHealthAnswers from './OlderHealthAnswers';

interface HealthRecordsFormProps {
  employeeId: string;
  healthRecord: EmployeeHealthRecord | null;
  /** Where Cancel goes. Without it the form has no Cancel button. */
  cancelHref?: string;
}

export default function HealthRecordsForm({ employeeId, healthRecord, cancelHref }: HealthRecordsFormProps) {
  const [state, formAction, pending] = useActionState(upsertHealthRecord, null);
  const [hasAllergies, setHasAllergies] = useState(Boolean(healthRecord?.has_allergies ?? healthRecord?.allergies));
  const router = useRouter();
  const handledState = useRef<ActionFormState | null>(null);

  useEffect(() => {
    if (state?.type !== 'success' || handledState.current === state) return;
    handledState.current = state;
    toast.success(state.message || 'Health record updated successfully.');
    router.push(`/employees/${employeeId}?tab=health`);
  }, [state, router, employeeId]);

  // onSubmit rather than a form action: a React 19 form action resets the form after every
  // submit, so a refused save wiped the answers.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => formAction(formData));
  };

  interface FieldConfig {
    name: string;
    label: string;
    type?: 'textarea' | 'checkbox' | 'text' | 'email' | 'select' | 'date';
    defaultValue?: string | null;
    defaultChecked?: boolean;
    rows?: number;
    helpText?: string;
    options?: Array<{ value: string; label: string }>;
    onChange?: (checked: boolean) => void;
  }
  
  const renderField = (field: FieldConfig) => {
    const error = state?.errors?.[field.name]?.join(' ') || undefined;

    if (field.type === 'checkbox') {
      return (
        <Checkbox
          key={field.name}
          id={field.name}
          name={field.name}
          label={field.label}
          defaultChecked={field.defaultChecked}
          onChange={field.onChange}
        />
      );
    }

    return (
      <Field
        key={field.name}
        label={field.label}
        className={field.type === 'textarea' ? 'sm:col-span-2' : undefined}
      >
        {field.type === 'textarea' ? (
          <Textarea
            name={field.name}
            id={field.name}
            defaultValue={typeof field.defaultValue === 'string' ? field.defaultValue : ''}
            rows={3}
            error={error}
          />
        ) : (
          <Input
            type={field.type || 'text'}
            name={field.name}
            id={field.name}
            defaultValue={field.defaultValue || ''}
            error={error}
          />
        )}
      </Field>
    );
  };

  const hasAllergiesField: FieldConfig = {
    name: 'has_allergies',
    label: HEALTH_QUESTIONS.has_allergies,
    type: 'checkbox',
    defaultChecked: hasAllergies,
    onChange: (checked: boolean) => setHasAllergies(checked),
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <input type="hidden" name="employee_id" value={employeeId} />

      {/* The two questions every starter is asked now (health-questions.ts). Only these are
          sent on save, so the older answers shown below are never overwritten. */}
      <Card>
        <CardHeader title="Health" subtitle="Confidential health and medical information" />
        <CardBody className="space-y-4">
          {renderField(hasAllergiesField)}
          {hasAllergies && renderField({ name: 'allergies', label: HEALTH_QUESTIONS.allergies, type: 'textarea', defaultValue: healthRecord?.allergies })}
          {renderField({
            name: 'work_safety_notes',
            label: HEALTH_QUESTIONS.work_safety_notes,
            type: 'textarea',
            defaultValue: healthRecord?.work_safety_notes,
          })}
        </CardBody>
      </Card>

      <OlderHealthAnswers healthRecord={healthRecord} />

      {state?.type === 'error' && !state.errors && (
        <Alert tone="danger">{state.message}</Alert>
      )}

      <FormFooter>
        {cancelHref && (
          <LinkButton href={cancelHref} variant="secondary">
            Cancel
          </LinkButton>
        )}
        <Button type="submit" loading={pending} variant="primary">
          Save Health Records
        </Button>
      </FormFooter>
    </form>
  );
}
