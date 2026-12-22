/**
 * The New Employee page's form state and the checks run before anything is saved. Kept out of
 * the page component so the sections, the save and the tests share one copy.
 */
import { formatPhoneForStorage } from '@/lib/utils'

export type RightToWorkDocumentType = 'Passport' | 'Biometric Residence Permit' | 'Share Code' | 'Other' | 'List A' | 'List B'
export type RightToWorkCheckMethod = 'manual' | 'online' | 'digital'

export interface EmergencyContactDraft {
  name: string
  relationship: string
  phone_number: string
  mobile_number: string
  address: string
}

export type NewEmployeeChecklistField =
  | 'private_whatsapp_added'
  | 'team_whatsapp_added'
  | 'till_system_setup'
  | 'training_flow_setup'

export type EmployeeSetupState = {
  employee: {
    first_name: string
    last_name: string
    preferred_name: string
    email_address: string
    job_title: string
    employment_start_date: string
    employment_end_date: string
    date_of_birth: string
    address: string
    post_code: string
    phone_number: string
    mobile_number: string
    first_shift_date: string
    uniform_preference: string
    keyholder_status: boolean
  }
  emergency_contacts: {
    primary: EmergencyContactDraft
    secondary: EmergencyContactDraft
  }
  financial: {
    ni_number: string
    bank_name: string
    bank_sort_code: string
    bank_account_number: string
    payee_name: string
    branch_address: string
  }
  health: {
    has_allergies: boolean
    allergies: string
    work_safety_notes: string
  }
  right_to_work: {
    enabled: boolean
    check_method: RightToWorkCheckMethod | ''
    document_type: RightToWorkDocumentType | ''
    document_reference: string
    document_details: string
    verification_date: string
    document_expiry_date: string
    follow_up_date: string
    document_photo: File | null
  }
  // No employee_agreement_accepted: it is ticked by the signing feature when the employee signs
  // their agreement, never by hand.
  onboarding: Record<NewEmployeeChecklistField, boolean>
}

const EMPTY_CONTACT: EmergencyContactDraft = { name: '', relationship: '', phone_number: '', mobile_number: '', address: '' }

export const DEFAULT_SETUP_STATE: EmployeeSetupState = {
  employee: {
    first_name: '',
    last_name: '',
    preferred_name: '',
    email_address: '',
    job_title: '',
    employment_start_date: '',
    employment_end_date: '',
    date_of_birth: '',
    address: '',
    post_code: '',
    phone_number: '',
    mobile_number: '',
    first_shift_date: '',
    uniform_preference: '',
    keyholder_status: false,
  },
  emergency_contacts: { primary: { ...EMPTY_CONTACT }, secondary: { ...EMPTY_CONTACT } },
  financial: {
    ni_number: '',
    bank_name: '',
    bank_sort_code: '',
    bank_account_number: '',
    payee_name: '',
    branch_address: '',
  },
  health: { has_allergies: false, allergies: '', work_safety_notes: '' },
  right_to_work: {
    enabled: false,
    check_method: '',
    document_type: '',
    document_reference: '',
    document_details: '',
    verification_date: '',
    document_expiry_date: '',
    follow_up_date: '',
    document_photo: null,
  },
  onboarding: {
    private_whatsapp_added: false,
    team_whatsapp_added: false,
    till_system_setup: false,
    training_flow_setup: false,
  },
}

export const CHECKLIST_LABELS: Record<NewEmployeeChecklistField, string> = {
  private_whatsapp_added: 'Added to private WhatsApp',
  team_whatsapp_added: 'Added to team WhatsApp',
  till_system_setup: 'Setup on till system',
  training_flow_setup: 'Training setup in Flow',
}

export type SetupTab = 'employee' | 'contacts' | 'bank' | 'health' | 'rtw' | 'agreement'

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'] as const

/** "12-34-56" as "one-two-three-four-five-six", so a sort code can be read back over the phone. */
export function digitsToWords(input: string): string {
  const digits = input.replace(/\D/g, '')
  if (!digits) return ''
  return digits
    .split('')
    .map((d) => DIGIT_WORDS[Number(d) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9])
    .join('-')
}

/** True when the number would be accepted by the phone storage format the server uses. */
export function isValidPhoneNumber(value: string): boolean {
  try {
    formatPhoneForStorage(value)
    return true
  } catch {
    return false
  }
}

export function hasAnyEmergencyContact(contact: EmergencyContactDraft): boolean {
  return Boolean(
    contact.name.trim() ||
      contact.relationship.trim() ||
      contact.phone_number.trim() ||
      contact.mobile_number.trim() ||
      contact.address.trim()
  )
}

/** True when anything has been typed or ticked, so leaving the page would lose work. */
export function isSetupDirty(state: EmployeeSetupState): boolean {
  if (state.right_to_work.document_photo) return true
  const withoutFile = { ...state, right_to_work: { ...state.right_to_work, document_photo: null } }
  return JSON.stringify(withoutFile) !== JSON.stringify(DEFAULT_SETUP_STATE)
}

/**
 * Everything that would stop a section saving, checked before the employee is created, so a
 * problem never leaves a half-made employee behind.
 */
export function findSetupProblems(state: EmployeeSetupState): Array<{ tab: SetupTab; message: string }> {
  const problems: Array<{ tab: SetupTab; message: string }> = []
  const employee = state.employee
  if (!employee.first_name.trim()) problems.push({ tab: 'employee', message: 'First name' })
  if (!employee.last_name.trim()) problems.push({ tab: 'employee', message: 'Last name' })
  if (!employee.email_address.trim()) problems.push({ tab: 'employee', message: 'Email address' })
  if (!employee.job_title.trim()) problems.push({ tab: 'employee', message: 'Job title' })
  if (!employee.employment_start_date) problems.push({ tab: 'employee', message: 'Employment start date' })

  const { primary, secondary } = state.emergency_contacts
  if (hasAnyEmergencyContact(primary)) {
    if (!primary.name.trim()) problems.push({ tab: 'contacts', message: 'Primary contact name' })
    if (!primary.phone_number.trim() && !primary.mobile_number.trim()) {
      problems.push({ tab: 'contacts', message: 'Primary contact telephone or mobile' })
    }
  }
  if (hasAnyEmergencyContact(secondary) && !secondary.name.trim()) {
    problems.push({ tab: 'contacts', message: 'Secondary contact name' })
  }
  const numbers: Array<[string, string]> = [
    ['Primary contact telephone', primary.phone_number],
    ['Primary contact mobile', primary.mobile_number],
    ['Secondary contact telephone', secondary.phone_number],
    ['Secondary contact mobile', secondary.mobile_number],
  ]
  for (const [label, value] of numbers) {
    if (value.trim() && !isValidPhoneNumber(value)) {
      problems.push({ tab: 'contacts', message: `${label} (not a valid phone number)` })
    }
  }

  if (state.right_to_work.enabled) {
    // The save refuses a check with no method (it does not count as a recorded check).
    if (!state.right_to_work.check_method) problems.push({ tab: 'rtw', message: 'Right to work check method' })
    if (!state.right_to_work.document_type) problems.push({ tab: 'rtw', message: 'Right to work document type' })
    if (!state.right_to_work.verification_date) problems.push({ tab: 'rtw', message: 'Right to work verification date' })
  }

  return problems
}

/** The setup steps sent to createEmployeeWithSetup alongside the employee's own form. */
export interface NewEmployeeSetupInput {
  contacts: Array<{
    priority: 'Primary' | 'Secondary'
    name: string
    relationship: string | null
    phone_number: string | null
    mobile_number: string | null
    address: string | null
  }>
  rightToWork: {
    document_type: RightToWorkDocumentType
    check_method: RightToWorkCheckMethod
    document_reference: string | null
    document_details: string | null
    verification_date: string
    document_expiry_date: string | null
    follow_up_date: string | null
  } | null
  checklist: NewEmployeeChecklistField[]
}

const blankToNull = (value: string): string | null => (value.trim() ? value.trim() : null)

/** The employee form the create action reads: blank optional fields are left out. */
export function buildEmployeeFormData(state: EmployeeSetupState): FormData {
  const form = new FormData()
  const { employee, financial, health } = state
  form.append('first_name', employee.first_name.trim())
  form.append('last_name', employee.last_name.trim())
  // Only sent when filled in: the action treats an absent field as "leave alone".
  if (employee.preferred_name.trim()) form.append('preferred_name', employee.preferred_name.trim())
  form.append('email_address', employee.email_address.trim())
  form.append('job_title', employee.job_title.trim())
  form.append('employment_start_date', employee.employment_start_date)
  // Someone added here is Active. Onboarding is reached through Invite, which sends the link.
  form.append('status', 'Active')

  const optional: Array<[string, string]> = [
    ['employment_end_date', employee.employment_end_date],
    ['date_of_birth', employee.date_of_birth],
    ['address', employee.address],
    ['post_code', employee.post_code],
    ['phone_number', employee.phone_number],
    ['mobile_number', employee.mobile_number],
    ['first_shift_date', employee.first_shift_date],
    ['uniform_preference', employee.uniform_preference],
    ['ni_number', financial.ni_number],
    ['bank_name', financial.bank_name],
    ['bank_sort_code', financial.bank_sort_code],
    ['bank_account_number', financial.bank_account_number],
    ['payee_name', financial.payee_name],
    ['branch_address', financial.branch_address],
  ]
  for (const [key, value] of optional) {
    if (value) form.append(key, value)
  }
  form.append('keyholder_status', String(employee.keyholder_status))

  // Health: the shorter form, allergies and one open safety question.
  form.append('has_allergies', String(health.has_allergies))
  if (health.has_allergies && health.allergies) form.append('allergies', health.allergies)
  if (health.work_safety_notes.trim()) form.append('work_safety_notes', health.work_safety_notes.trim())
  return form
}

export function buildSetupInput(state: EmployeeSetupState): NewEmployeeSetupInput {
  const { primary, secondary } = state.emergency_contacts
  const contacts: NewEmployeeSetupInput['contacts'] = []
  for (const [contact, priority] of [[primary, 'Primary'], [secondary, 'Secondary']] as const) {
    if (!hasAnyEmergencyContact(contact)) continue
    contacts.push({
      priority,
      name: contact.name.trim(),
      relationship: blankToNull(contact.relationship),
      phone_number: blankToNull(contact.phone_number),
      mobile_number: blankToNull(contact.mobile_number),
      address: blankToNull(contact.address),
    })
  }

  const rtw = state.right_to_work
  const rightToWork: NewEmployeeSetupInput['rightToWork'] =
    rtw.enabled && rtw.document_type && rtw.check_method
      ? {
          document_type: rtw.document_type,
          check_method: rtw.check_method,
          document_reference: blankToNull(rtw.document_reference),
          document_details: blankToNull(rtw.document_details),
          verification_date: rtw.verification_date,
          document_expiry_date: rtw.document_expiry_date || null,
          follow_up_date: rtw.follow_up_date || null,
        }
      : null

  const checklist = (Object.entries(state.onboarding) as Array<[NewEmployeeChecklistField, boolean]>)
    .filter(([, checked]) => checked)
    .map(([field]) => field)

  return { contacts, rightToWork, checklist }
}
