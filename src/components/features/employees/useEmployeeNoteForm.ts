'use client'

import { startTransition, useActionState, useEffect, useRef, type FormEvent, type RefObject } from 'react'
import { addEmployeeNote } from '@/app/actions/employeeActions'
import type { NoteFormState } from '@/types/actions'
import { toast } from '@/ds'

interface UseEmployeeNoteFormOptions {
  /** Runs once for each note that saved, after the box has been cleared. */
  onSaved?: () => void
}

interface UseEmployeeNoteForm {
  state: NoteFormState
  pending: boolean
  formRef: RefObject<HTMLFormElement | null>
  handleSubmit: (event: FormEvent<HTMLFormElement>) => void
  /** The note box's own error, if the note was refused for what it says. */
  noteError: string | undefined
}

/**
 * The add-note form on an employee record, shared by the Notes card and the phone quick-add sheet.
 *
 * It submits through onSubmit rather than a form action: React 19 resets a form after every form
 * action, so a refused note was lost. The box is cleared only once the note has saved. The action
 * revalidates the employee page, which brings the new note in, so nothing here refreshes it.
 */
export function useEmployeeNoteForm({ onSaved }: UseEmployeeNoteFormOptions = {}): UseEmployeeNoteForm {
  const [state, dispatch, pending] = useActionState(addEmployeeNote, null)
  const formRef = useRef<HTMLFormElement>(null)
  // Each result is handled once, so a re-render cannot clear the box or toast again.
  const handledState = useRef<NoteFormState>(null)
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved

  useEffect(() => {
    if (!state || handledState.current === state) return
    handledState.current = state

    if (state.type === 'success') {
      formRef.current?.reset()
      onSavedRef.current?.()
    }

    if (state.type === 'error' && state.message && !state.errors?.note_text) {
      toast.error(state.message)
    }
  }, [state])

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const formData = new FormData(event.currentTarget)
    startTransition(() => dispatch(formData))
  }

  return {
    state,
    pending,
    formRef,
    handleSubmit,
    noteError: state?.errors?.note_text?.join(' ') || undefined,
  }
}
