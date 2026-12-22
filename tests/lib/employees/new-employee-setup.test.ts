import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SETUP_STATE,
  buildEmployeeFormData,
  buildSetupInput,
  digitsToWords,
  findSetupProblems,
  isSetupDirty,
  isValidPhoneNumber,
  type EmployeeSetupState,
} from '@/lib/employees/new-employee-setup'

function stateWith(overrides: Partial<{ [K in keyof EmployeeSetupState]: Partial<EmployeeSetupState[K]> }>): EmployeeSetupState {
  const base = structuredClone(DEFAULT_SETUP_STATE)
  return {
    ...base,
    employee: { ...base.employee, ...overrides.employee },
    emergency_contacts: { ...base.emergency_contacts, ...overrides.emergency_contacts },
    financial: { ...base.financial, ...overrides.financial },
    health: { ...base.health, ...overrides.health },
    right_to_work: { ...base.right_to_work, ...overrides.right_to_work },
    onboarding: { ...base.onboarding, ...overrides.onboarding },
  }
}

const required = {
  first_name: 'Jo',
  last_name: 'Bloggs',
  email_address: 'jo@example.com',
  job_title: 'Bar',
  employment_start_date: '2026-11-10',
}

describe('new employee setup helpers', () => {
  it('reads digits back as words', () => {
    expect(digitsToWords('12-34-56')).toBe('one-two-three-four-five-six')
    expect(digitsToWords('')).toBe('')
  })

  it('checks phone numbers the way the server stores them', () => {
    expect(isValidPhoneNumber('07561 773635')).toBe(true)
    expect(isValidPhoneNumber('0756 177')).toBe(false)
  })

  it('needs a check method for a right to work check, as the save does', () => {
    const problems = findSetupProblems(
      stateWith({ employee: required, right_to_work: { enabled: true, document_type: 'Passport', verification_date: '2026-11-02' } })
    )
    expect(problems).toEqual([{ tab: 'rtw', message: 'Right to work check method' }])
  })

  it('is dirty only once something is typed, ticked or chosen', () => {
    expect(isSetupDirty(structuredClone(DEFAULT_SETUP_STATE))).toBe(false)
    expect(isSetupDirty(stateWith({ employee: { first_name: 'J' } }))).toBe(true)
    expect(isSetupDirty(stateWith({ onboarding: { till_system_setup: true } }))).toBe(true)
    const file = new File(['x'], 'passport.pdf', { type: 'application/pdf' })
    expect(isSetupDirty(stateWith({ right_to_work: { document_photo: file } }))).toBe(true)
  })

  it('always sends Active, and leaves blank optional fields out', () => {
    const form = buildEmployeeFormData(stateWith({ employee: required }))
    expect(form.get('status')).toBe('Active')
    expect(form.has('post_code')).toBe(false)
    expect(form.has('preferred_name')).toBe(false)
  })

  it('builds the setup steps from the filled-in sections only', () => {
    const input = buildSetupInput(
      stateWith({
        emergency_contacts: {
          primary: { name: ' Alex ', relationship: '', phone_number: '', mobile_number: '07561 773635', address: '' },
          secondary: { name: '', relationship: '', phone_number: '', mobile_number: '', address: '' },
        },
        right_to_work: { enabled: true, check_method: 'manual', document_type: 'Passport', verification_date: '2026-11-02' },
        onboarding: { private_whatsapp_added: true },
      })
    )
    expect(input.contacts).toEqual([
      { priority: 'Primary', name: 'Alex', relationship: null, phone_number: null, mobile_number: '07561 773635', address: null },
    ])
    expect(input.rightToWork).toMatchObject({ document_type: 'Passport', check_method: 'manual', document_expiry_date: null })
    expect(input.checklist).toEqual(['private_whatsapp_added'])
  })
})
