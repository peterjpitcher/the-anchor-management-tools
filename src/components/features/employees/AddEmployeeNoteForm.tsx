'use client'

import { Alert, Button, FormFooter, Textarea } from '@/ds'
import { useEmployeeNoteForm } from './useEmployeeNoteForm'

interface AddEmployeeNoteFormProps {
  employeeId: string
}

export default function AddEmployeeNoteForm({ employeeId }: AddEmployeeNoteFormProps) {
  const { state, pending, formRef, handleSubmit, noteError } = useEmployeeNoteForm()

  return (
    <form onSubmit={handleSubmit} ref={formRef} className="space-y-3">
      <Textarea
        rows={3}
        name="note_text"
        id="note_text"
        aria-label="Add a note"
        placeholder="Add a note..."
        defaultValue=""
        error={noteError}
      />

      <input type="hidden" name="employee_id" value={employeeId} />

      {state?.errors?.general && (
        <Alert tone="danger" size="sm">{state.errors.general.join(' ')}</Alert>
      )}
      {state?.type === 'error' && state.message && !state.errors && (
        <Alert tone="danger" size="sm">{state.message}</Alert>
      )}

      <FormFooter start={<span className="text-xs">Each note is kept with the date and time it was added and who added it.</span>}>
        <Button type="submit" variant="primary" loading={pending}>
          Add Note
        </Button>
      </FormFooter>
    </form>
  )
}
