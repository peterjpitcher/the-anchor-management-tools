'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, ConfirmDialog, FormFooter, Icon, PageLayout, Tabs, toast } from '@/ds'
import { EMPLOYEES_BACK_TO_LIST } from '../_shared/nav'
import { createEmployeeWithSetup, createRightToWorkDocumentUploadUrl, upsertRightToWork } from '@/app/actions/employeeActions'
import { useSupabase } from '@/components/providers/SupabaseProvider'
import {
  DEFAULT_SETUP_STATE,
  buildEmployeeFormData,
  buildSetupInput,
  findSetupProblems,
  isSetupDirty,
  type EmployeeSetupState,
  type SetupTab,
} from '@/lib/employees/new-employee-setup'
import { EmployeeDetailsSection } from './_components/EmployeeDetailsSection'
import { EmergencyContactsSection } from './_components/EmergencyContactsSection'
import { BankDetailsSection } from './_components/BankDetailsSection'
import { HealthSection } from './_components/HealthSection'
import { RightToWorkSection } from './_components/RightToWorkSection'
import { AgreementSection } from './_components/AgreementSection'

/**
 * Uploads the right to work scan once the employee exists (its storage path carries their id) and
 * attaches it to the check the setup saved. Returns the problem in plain words, or null.
 */
async function attachRightToWorkScan(
  supabase: ReturnType<typeof useSupabase>,
  employeeId: string,
  rtw: EmployeeSetupState['right_to_work'],
  file: File
): Promise<string | null> {
  const signedUpload = await createRightToWorkDocumentUploadUrl(employeeId, file.name, file.type, file.size)
  if (signedUpload.type === 'error') {
    return `Right to work document: ${signedUpload.message || 'the upload could not be prepared'}`
  }
  const uploadResult = await supabase.storage
    .from('employee-attachments')
    .uploadToSignedUrl(signedUpload.path, signedUpload.token, file, { upsert: false, contentType: file.type })
  if (uploadResult.error) {
    // Storage's own text stays in the console; the summary says what happened.
    console.error('[NewEmployeeOnboarding] Right to work document upload failed', uploadResult.error)
    return 'Right to work document: it could not be uploaded'
  }

  const form = new FormData()
  form.append('employee_id', employeeId)
  form.append('document_type', rtw.document_type)
  form.append('check_method', rtw.check_method)
  form.append('verification_date', rtw.verification_date)
  if (rtw.document_reference) form.append('document_reference', rtw.document_reference)
  if (rtw.document_expiry_date) form.append('document_expiry_date', rtw.document_expiry_date)
  if (rtw.follow_up_date) form.append('follow_up_date', rtw.follow_up_date)
  if (rtw.document_details) form.append('document_details', rtw.document_details)
  form.append('photo_storage_path', signedUpload.path)
  const result = await upsertRightToWork(null, form)
  return result?.type === 'error' ? `Right to work document: ${result.message || 'it could not be attached'}` : null
}

/**
 * New Employee: one section per tab, each keeping its own state (a keystroke re-renders that
 * section only). The page holds the whole form in a ref and reads it when it saves, which is one
 * server action (createEmployeeWithSetup) plus the scan upload when there is one. Leaving with
 * unsaved changes asks first.
 */
export default function NewEmployeeOnboardingClient() {
  const router = useRouter()
  const supabase = useSupabase()
  const store = useRef<EmployeeSetupState>(DEFAULT_SETUP_STATE)
  const [activeTab, setActiveTab] = useState<string>('employee')
  const [dirty, setDirty] = useState(false)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [isPending, startTransition] = useTransition()
  // Set once the employee is saved, so leaving for their page does not ask about losing work.
  const savedRef = useRef(false)

  const handleChange = useCallback(() => setDirty(isSetupDirty(store.current)), [])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      if (savedRef.current) return
      event.preventDefault()
      // Older browsers need a value set to show their own prompt.
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const leave = useCallback(() => {
    if (dirty && !savedRef.current) {
      setConfirmLeave(true)
      return
    }
    router.push(EMPLOYEES_BACK_TO_LIST.href)
  }, [dirty, router])

  const handleCreateEmployee = () => {
    const state = store.current
    const problems = findSetupProblems(state)
    if (problems.length > 0) {
      toast.error(`Please fill in or correct: ${problems.map((problem) => problem.message).join(', ')}. Nothing has been saved yet.`, {
        duration: 10000,
      })
      setActiveTab(problems[0].tab satisfies SetupTab)
      return
    }

    startTransition(async () => {
      let employeeId: string
      const followUpErrors: string[] = []
      try {
        const result = await createEmployeeWithSetup(buildEmployeeFormData(state), buildSetupInput(state))
        if (result.type !== 'success') {
          toast.error(result.message)
          return
        }
        employeeId = result.employeeId
        followUpErrors.push(...result.followUpErrors)
      } catch (error) {
        console.error('[NewEmployeeOnboarding] Create failed', error)
        toast.error('Failed to create employee. Please check the form and try again.')
        return
      }

      const scan = state.right_to_work.enabled ? state.right_to_work.document_photo : null
      if (scan) {
        try {
          const problem = await attachRightToWorkScan(supabase, employeeId, state.right_to_work, scan)
          if (problem) followUpErrors.push(problem)
        } catch (error) {
          console.error('[NewEmployeeOnboarding] Right to work scan failed', error)
          followUpErrors.push('Right to work document: it could not be uploaded')
        }
      }

      savedRef.current = true
      if (followUpErrors.length > 0) {
        toast.error(`Employee created, but these did not save: ${followUpErrors.join('; ')}. Add them on the employee's page.`, {
          duration: 20000,
        })
      } else {
        toast.success('Employee created successfully!')
      }
      router.push(`/employees/${employeeId}`)
    })
  }

  // Built once: the sections read and write the store themselves, so the page re-rendering (a
  // tab change, the save starting) does not re-render their fields.
  const tabs = useMemo(
    () => [
      { id: 'employee', label: 'Employee Details', content: <EmployeeDetailsSection store={store} onChange={handleChange} /> },
      { id: 'contacts', label: 'Emergency Contacts', content: <EmergencyContactsSection store={store} onChange={handleChange} /> },
      { id: 'bank', label: 'Bank Details', content: <BankDetailsSection store={store} onChange={handleChange} /> },
      { id: 'health', label: 'Health Information', content: <HealthSection store={store} onChange={handleChange} /> },
      { id: 'rtw', label: 'Right to Work', content: <RightToWorkSection store={store} onChange={handleChange} /> },
      { id: 'agreement', label: 'Agreement & Setup', content: <AgreementSection store={store} onChange={handleChange} /> },
    ],
    [handleChange]
  )

  return (
    <PageLayout
      title="New Employee"
      subtitle="Enter their details yourself. Every section except Employee Details can be filled in later."
      backButton={{ label: EMPLOYEES_BACK_TO_LIST.label, onBack: leave }}
      containerSize="md"
    >
      {/* Six tabs are wider than the form column; wrap them rather than hide the last ones off
          the edge, since the DS strip hides its scrollbar. */}
      <Tabs aria-label="New employee details" tabs={tabs} activeTab={activeTab} onTabChange={setActiveTab} className="flex-wrap" />

      <Alert tone="info">
        You can move between tabs without losing your progress. Create Employee saves the employee with every
        section you filled in.
      </Alert>

      <FormFooter>
        <Button type="button" variant="secondary" onClick={leave} disabled={isPending}>
          Cancel
        </Button>
        <Button type="button" variant="primary" onClick={handleCreateEmployee} loading={isPending} icon={<Icon name="save" size={16} />}>
          Create Employee
        </Button>
      </FormFooter>

      <ConfirmDialog
        open={confirmLeave}
        onClose={() => setConfirmLeave(false)}
        onConfirm={() => {
          savedRef.current = true
          setConfirmLeave(false)
          router.push(EMPLOYEES_BACK_TO_LIST.href)
        }}
        title="Leave without saving?"
        message="The details you have entered for this employee will be lost."
        confirmLabel="Leave without saving"
        cancelLabel="Keep editing"
        tone="danger"
      />
    </PageLayout>
  )
}
