'use client';

import { useState } from 'react';
import { Alert, Button, Checkbox, Field, Input, Textarea } from '@/ds';
import { StepFooter, StepSection, thrownStepError } from './StepParts';
import { saveOnboardingSection } from '@/app/actions/employeeInvite';
import { HEALTH_QUESTIONS } from '@/lib/employees/health-questions';

interface HealthData {
  has_allergies: boolean;
  allergies: string;
  work_safety_notes: string;
}

interface HealthStepProps {
  token: string;
  /** The last saved values, from the wizard (not the page load), so Back shows what was saved. */
  initialData?: Partial<HealthData>;
  /** Already saved: unchanged answers move on without saving again. */
  saved?: boolean;
  onSuccess: (data: HealthData) => void;
  onBack?: () => void;
  /** Called when the server says this browser needs to sign in first. */
  onSignInRequired?: () => void;
}

export default function HealthStep({ token, initialData, saved = false, onSuccess, onBack, onSignInRequired }: HealthStepProps) {
  const [startingValues] = useState<HealthData>(() => ({
    has_allergies: initialData?.has_allergies ?? false,
    allergies: initialData?.allergies ?? '',
    work_safety_notes: initialData?.work_safety_notes ?? '',
  }));
  const [data, setData] = useState<HealthData>(startingValues);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    // Nothing changed since the last save: move on without writing it again.
    if (saved && JSON.stringify(data) === JSON.stringify(startingValues)) {
      onSuccess(data);
      return;
    }

    setLoading(true);

    try {
      const result = await saveOnboardingSection(token, 'health', {
        has_allergies: data.has_allergies,
        allergies: data.has_allergies ? (data.allergies || null) : null,
        work_safety_notes: data.work_safety_notes.trim() || null,
      });


      if (result.success) {
        onSuccess(data);
      } else {
        if (result.code === 'sign_in_required') onSignInRequired?.();
        setError(result.error || 'Failed to save. Please try again.');
      }
    } catch (caught) {
      setError(thrownStepError('Saving health details', caught));
    } finally {
      setLoading(false);
    }
  };

  const checkField = (id: keyof HealthData, label: string) => (
    <Checkbox
      checked={data[id] as boolean}
      // The DS Checkbox hands the handler a boolean. The raw checkbox it replaced handed over
      // the change event, which was once written straight into state, so every health,
      // allergy and disability flag was stored as a React SyntheticEvent instead of true or false.
      onChange={(checked) => setData({ ...data, [id]: checked })}
      label={label}
    />
  );

  const textareaField = (id: keyof HealthData, label: string) => (
    <Field label={label}>
      <Textarea
        id={id}
        value={data[id] as string}
        onChange={(e) => setData({ ...data, [id]: e.target.value })}
        rows={3}
      />
    </Field>
  );

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {/* Every question here is optional: the save sends blanks as empty and unticked boxes as
          no, and neither the form nor the server requires any of them. */}
      <div className="space-y-2 text-sm text-text-muted">
        <p>
          Only managers who can edit staff records can see these answers. They help us keep you safe
          at work and make any changes you might need.
        </p>
        <p>You do not have to answer any of these questions.</p>
      </div>

      {/* The questions come from one shared list, so staff read the same question the starter
          answered (health-questions.ts). */}
      <StepSection title="Allergies">
        {checkField('has_allergies', HEALTH_QUESTIONS.has_allergies)}
        {data.has_allergies && textareaField('allergies', HEALTH_QUESTIONS.allergies)}
      </StepSection>

      <hr className="border-border" />

      <StepSection title="Keeping you safe at work">
        {textareaField('work_safety_notes', HEALTH_QUESTIONS.work_safety_notes)}
      </StepSection>

      {error && <Alert tone="danger">{error}</Alert>}

      <StepFooter onBack={onBack}>
        <Button type="submit" variant="primary" loading={loading}>
          Save & Continue
        </Button>
      </StepFooter>
    </form>
  );
}
