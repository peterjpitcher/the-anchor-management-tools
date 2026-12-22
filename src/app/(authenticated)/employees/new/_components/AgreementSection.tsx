'use client'

import { memo } from 'react'
import { Alert, Card, CardBody, CardHeader, Checkbox, Section } from '@/ds'
import { CHECKLIST_LABELS, type NewEmployeeChecklistField } from '@/lib/employees/new-employee-setup'
import { useSetupSlice, type SetupSectionProps } from './setup-store'

const KEY_POINTS: Array<{ title: string; points: string[] }> = [
  {
    title: 'Zero Tolerance',
    points: [
      'Theft (immediate dismissal)',
      'Drugs/alcohol on duty (immediate dismissal)',
      'Giving/taking drinks without charging/paying (immediate dismissal)',
      'Free pouring drinks (immediate dismissal)',
      'No ID, no sale (under 25 check)',
    ],
  },
  {
    title: 'Daily Essentials',
    points: [
      'Arrive 15 minutes early',
      'Clock in/out every shift',
      'Complete daily checklist',
      'Phones off during shifts (except breaks)',
      'Report cash errors immediately',
    ],
  },
  {
    title: 'Critical Procedures',
    points: [
      'No discounts/refunds/tabs without approval',
      'Use correct measures (no free-pouring)',
      'Complete closing before clocking out',
      'Report incidents immediately',
    ],
  },
]

export const AgreementSection = memo(function AgreementSection({ store, onChange }: SetupSectionProps) {
  const [checklist, update] = useSetupSlice(store, 'onboarding', onChange)

  return (
    <div className="space-y-6">
      <Alert tone="info">Use this section to confirm the employee has received the handbook and to record office setup tasks.</Alert>

      <Section title="Key Points (Quick Reference)">
        <div className="grid gap-4 lg:grid-cols-3">
          {KEY_POINTS.map((group) => (
            <Card key={group.title}>
              <CardHeader title={group.title} />
              <CardBody>
                <ul className="list-disc space-y-1 pl-5 text-sm text-text">
                  {group.points.map((point) => (
                    <li key={point}>{point}</li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          ))}
        </div>
      </Section>

      {/* No tick box: the agreement is signed through the signing feature, and the checklist
          records it when the employee signs. A hand-set tick had no signed copy behind it. */}
      <Card>
        <CardHeader title="Employee Agreement" />
        <CardBody>
          <p className="text-sm text-text">
            Once the employee is created, use Send for Signature on their page to send them the agreement. It is marked
            as accepted when they sign it.
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Office Use Checklist" />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          {(Object.keys(CHECKLIST_LABELS) as NewEmployeeChecklistField[]).map((field) => (
            <Checkbox
              key={field}
              checked={checklist[field]}
              onChange={(checked) => update(field, checked)}
              label={CHECKLIST_LABELS[field]}
            />
          ))}
        </CardBody>
      </Card>
    </div>
  )
})
