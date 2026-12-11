// The starter and staff see the same health question for the same column (siblings#3).
//
// The onboarding Health step asked "Epilepsy", "Skin condition" and "Ear problems", while the
// staff form and the health tab showed the same columns as "Suffer with Epilepsy/Fits/Blackouts?",
// "Suffer with Eczema/Dermatitis/Skin Disease?" and "Suffer with Earache or Infection?", and
// illness_history as "Additional Medical Notes". A starter with blackouts but not epilepsy left
// the box unticked, and staff read "No" to a question the starter was never asked. All four
// screens now take every label from src/lib/employees/health-questions.ts, and so does the staff
// New Employee flow (tested in employeeStaffForms.test.tsx).
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmployeeHealthRecord } from '@/types/database'

const saveOnboardingSection = vi.fn()

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/app/actions/employeeInvite', () => ({
  saveOnboardingSection: (...args: unknown[]) => saveOnboardingSection(...args),
  submitOnboardingProfile: vi.fn(),
}))
vi.mock('@/app/actions/employeeActions', () => ({ upsertHealthRecord: vi.fn() }))

import HealthStep from '@/app/(employee-onboarding)/onboarding/[token]/steps/HealthStep'
import ReviewStep from '@/app/(employee-onboarding)/onboarding/[token]/steps/ReviewStep'
import HealthRecordsForm from '@/components/features/employees/HealthRecordsForm'
import HealthRecordsTab from '@/components/features/employees/HealthRecordsTab'
import {
  CURRENT_HEALTH_FIELDS,
  HEALTH_QUESTIONS,
  OLDER_HEALTH_FIELDS,
  OLDER_HEALTH_HEADING,
  type HealthQuestionField,
} from '@/lib/employees/health-questions'
import { allSections, filledOnboardingValues } from '../fixtures/onboarding/values'

/** The only answers the starter and a manager are asked for now (11 December 2026). */
const CURRENT = {
  has_allergies: true,
  allergies: 'Peanuts',
  work_safety_notes: 'Needs a stool, bad back',
}

/** Answers to the earlier, longer form: kept, shown read-only to managers, never overwritten. */
const OLDER = {
  doctor_name: 'Dr Patel',
  doctor_address: '1 Surgery Lane',
  had_absence_over_2_weeks_last_3_years: true,
  had_outpatient_treatment_over_3_months_last_3_years: false,
  absence_or_treatment_details: 'Broken leg in 2025',
  illness_history: 'Asthma as a child',
  recent_treatment: 'Physiotherapy in August',
  has_diabetes: false,
  has_epilepsy: true,
  has_skin_condition: false,
  has_depressive_illness: false,
  has_bowel_problems: false,
  has_ear_problems: false,
  is_registered_disabled: true,
  disability_reg_number: 'REG-123',
  disability_reg_expiry_date: '2027-03-31',
  disability_details: 'Uses a hearing aid',
}

function staffRecord(overrides: Partial<EmployeeHealthRecord> = {}): EmployeeHealthRecord {
  return {
    employee_id: 'employee-1',
    created_at: '2026-10-01T09:00:00Z',
    updated_at: '2026-10-01T09:00:00Z',
    ...OLDER,
    ...CURRENT,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('the shared health question list', () => {
  it('splits every answer column into the current form and the older one, with nothing in both', () => {
    const all = Object.keys(HEALTH_QUESTIONS) as HealthQuestionField[]
    expect([...CURRENT_HEALTH_FIELDS, ...OLDER_HEALTH_FIELDS].sort()).toEqual([...all].sort())
  })

  it('the starter saves only the current answers, and never the older ones', async () => {
    saveOnboardingSection.mockResolvedValue({ success: true })
    const onSuccess = vi.fn()
    render(<HealthStep token="invite-token" initialData={CURRENT} onSuccess={onSuccess} />)

    fireEvent.click(screen.getByRole('button', { name: 'Save & Continue' }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    const saved = saveOnboardingSection.mock.calls[0][2] as Record<string, unknown>
    expect(Object.keys(saved).sort()).toEqual([...CURRENT_HEALTH_FIELDS].sort())
    expect(saved.work_safety_notes).toBe('Needs a stool, bad back')
  })
})

describe('the starter is asked what staff will read', () => {
  it('the onboarding Health step asks the current questions by their shared wording, and no older ones', () => {
    render(<HealthStep token="invite-token" initialData={CURRENT} onSuccess={vi.fn()} />)

    for (const field of CURRENT_HEALTH_FIELDS) {
      expect(screen.getByLabelText(HEALTH_QUESTIONS[field])).toBeInTheDocument()
    }
    expect(screen.getByLabelText('Any allergies?')).toBeInTheDocument()
    expect(screen.getByLabelText('Anything we should know to keep you safe at work, or any adjustments you need?')).toHaveValue('Needs a stool, bad back')
    expect(screen.queryByLabelText(HEALTH_QUESTIONS.has_epilepsy)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(HEALTH_QUESTIONS.doctor_name)).not.toBeInTheDocument()
    expect(screen.queryByText(OLDER_HEALTH_HEADING)).not.toBeInTheDocument()
  })

  it('the Review step shows the current questions with the answers given', () => {
    const values = filledOnboardingValues()
    values.health = { ...CURRENT }
    render(<ReviewStep token="invite-token" values={values} savedSections={allSections(true)} />)

    const health = screen.getByRole('heading', { level: 3, name: 'Health Information' }).closest('li')!
    for (const field of CURRENT_HEALTH_FIELDS) {
      expect(within(health).getByText(HEALTH_QUESTIONS[field])).toBeInTheDocument()
    }
    expect(within(health).getByText('Peanuts')).toBeInTheDocument()
    expect(within(health).getByText('Needs a stool, bad back')).toBeInTheDocument()
    expect(within(health).queryByText(HEALTH_QUESTIONS.doctor_name)).not.toBeInTheDocument()
  })

  it('the Review step leaves out the allergy box the starter did not see', () => {
    const values = filledOnboardingValues()
    render(<ReviewStep token="invite-token" values={values} savedSections={allSections(true)} />)

    const health = screen.getByRole('heading', { level: 3, name: 'Health Information' }).closest('li')!
    const allergies = within(health).getByText(HEALTH_QUESTIONS.has_allergies).closest('div')!
    expect(within(allergies).getByText('No')).toBeInTheDocument()
    expect(within(health).queryByText(HEALTH_QUESTIONS.allergies)).not.toBeInTheDocument()
  })

  it('the staff health form edits the current answers, and shows the older ones read-only', () => {
    render(<HealthRecordsForm employeeId="employee-1" healthRecord={staffRecord()} cancelHref="/employees/employee-1" />)

    expect(screen.getByLabelText(HEALTH_QUESTIONS.has_allergies)).toBeChecked()
    expect(screen.getByLabelText(HEALTH_QUESTIONS.allergies)).toHaveValue('Peanuts')
    expect(screen.getByLabelText(HEALTH_QUESTIONS.work_safety_notes)).toHaveValue('Needs a stool, bad back')

    // Older answers are shown, but as text: nothing in the form can change or submit them.
    expect(screen.getByText(OLDER_HEALTH_HEADING)).toBeInTheDocument()
    expect(screen.getByText('Dr Patel')).toBeInTheDocument()
    expect(screen.getByText('Asthma as a child')).toBeInTheDocument()
    expect(screen.queryByLabelText(HEALTH_QUESTIONS.doctor_name)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(HEALTH_QUESTIONS.has_epilepsy)).not.toBeInTheDocument()
    const submitted = new FormData(screen.getByRole('button', { name: 'Save Health Records' }).closest('form')!)
    expect([...submitted.keys()].sort()).toEqual(['allergies', 'employee_id', 'has_allergies', 'work_safety_notes'])
  })

  it('the staff health tab shows the current answers, then the older ones under their own heading', () => {
    render(<HealthRecordsTab employeeId="employee-1" healthRecord={staffRecord()} canEdit />)

    const allergies = screen.getByText(HEALTH_QUESTIONS.has_allergies).closest('div')!
    expect(within(allergies).getByText('Yes')).toBeInTheDocument()
    const notes = screen.getByText(HEALTH_QUESTIONS.work_safety_notes).closest('div')!
    expect(within(notes).getByText('Needs a stool, bad back')).toBeInTheDocument()

    expect(screen.getByText(OLDER_HEALTH_HEADING)).toBeInTheDocument()
    const epilepsy = screen.getByText(HEALTH_QUESTIONS.has_epilepsy).closest('div')!
    expect(within(epilepsy).getByText('Yes')).toBeInTheDocument()
    expect(screen.getByText('31/03/2027')).toBeInTheDocument()
    // A "No" the earlier form saved by default is not worth a line.
    expect(screen.queryByText(HEALTH_QUESTIONS.has_diabetes)).not.toBeInTheDocument()
  })

  it('shows no older-answers block when there are none, and none at all when the record is withheld', () => {
    const { rerender } = render(
      <HealthRecordsTab
        employeeId="employee-1"
        healthRecord={staffRecord(Object.fromEntries(OLDER_HEALTH_FIELDS.map((field) => [field, typeof OLDER[field as keyof typeof OLDER] === 'boolean' ? false : null])) as Partial<EmployeeHealthRecord>)}
        canEdit
      />
    )
    expect(screen.queryByText(OLDER_HEALTH_HEADING)).not.toBeInTheDocument()
    rerender(<HealthRecordsTab employeeId="employee-1" healthRecord={staffRecord()} canEdit redacted />)
    expect(screen.queryByText(OLDER_HEALTH_HEADING)).not.toBeInTheDocument()
  })
})
