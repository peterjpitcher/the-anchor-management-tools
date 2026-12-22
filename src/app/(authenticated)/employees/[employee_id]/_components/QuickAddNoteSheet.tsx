'use client'

import { useState } from 'react'
import { useEmployeeNoteForm } from '@/components/features/employees/useEmployeeNoteForm'
import { Button, Icon, Modal, Textarea, toast } from '@/ds'

interface QuickAddNoteSheetProps {
  employeeId: string
  className?: string
}

/**
 * Fast path for adding an employee note on a phone: a prominent button that opens a bottom-sheet
 * composer, so a note can be added from the top of the page without scrolling down to the Notes
 * card. It shares the Notes card's form hook, so a refused note stays in the box.
 */
export function QuickAddNoteSheet({ employeeId, className }: QuickAddNoteSheetProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { pending: isPending, formRef, handleSubmit, noteError } = useEmployeeNoteForm({
    onSaved: () => {
      setOpen(false)
      toast.success('Note added')
    },
  })
  const formId = `quick-add-note-${employeeId}`

  return (
    <>
      <Button
        type="button"
        variant="primary"
        onClick={() => setOpen(true)}
        icon={<Icon name="plus" size={16} />}
        className={className}
      >
        Add Note
      </Button>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Add Note"
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={isPending}>
              Cancel
            </Button>
            <Button type="submit" form={formId} variant="primary" loading={isPending}>
              Add Note
            </Button>
          </>
        }
      >
        <form id={formId} ref={formRef} onSubmit={handleSubmit} className="space-y-4">
          <input type="hidden" name="employee_id" value={employeeId} />
          <Textarea
            id="quick-note-text"
            name="note_text"
            label="Note"
            rows={4}
            placeholder="Add a time-stamped note..."
            error={noteError}
            autoFocus
          />
        </form>
      </Modal>
    </>
  )
}
