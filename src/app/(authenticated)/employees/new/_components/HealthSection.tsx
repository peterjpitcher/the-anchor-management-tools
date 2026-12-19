'use client'

import { memo } from 'react'
import { Card, CardBody, CardHeader, Field, Fieldset, Radio, Textarea } from '@/ds'
import { HEALTH_QUESTIONS } from '@/lib/employees/health-questions'
import { useSetupSlice, type SetupSectionProps } from './setup-store'

/**
 * Every question is worded from lib/employees/health-questions.ts, as the starter's own onboarding
 * form and the staff health form and tab are, so each column is entered and read against the same
 * question.
 */
export const HealthSection = memo(function HealthSection({ store, onChange }: SetupSectionProps) {
  const [health, update] = useSetupSlice(store, 'health', onChange)

  return (
    <Card>
      <CardHeader title="Health" />
      <CardBody className="space-y-4">
        <Fieldset legend={HEALTH_QUESTIONS.has_allergies}>
          <div className="flex flex-wrap gap-6">
            <Radio name="has_allergies" value="yes" label="Yes" checked={health.has_allergies} onChange={() => update('has_allergies', true)} />
            <Radio name="has_allergies" value="no" label="No" checked={!health.has_allergies} onChange={() => update('has_allergies', false)} />
          </div>
        </Fieldset>

        {health.has_allergies && (
          <Field label={HEALTH_QUESTIONS.allergies}>
            <Textarea value={health.allergies} onChange={(e) => update('allergies', e.target.value)} rows={2} />
          </Field>
        )}

        <Field label={HEALTH_QUESTIONS.work_safety_notes}>
          <Textarea value={health.work_safety_notes} onChange={(e) => update('work_safety_notes', e.target.value)} rows={3} />
        </Field>
      </CardBody>
    </Card>
  )
})
