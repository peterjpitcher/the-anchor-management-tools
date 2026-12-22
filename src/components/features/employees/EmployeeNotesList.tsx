'use client'

import { useState, useTransition } from 'react'
import type { EmployeeNoteWithAuthor } from '@/app/actions/employeeDetails'
import { getEmployeeNotesPage } from '@/app/actions/employee-profile'
import { formatDateTime } from '@/lib/dateUtils'
import { Button, Empty, Icon, toast } from '@/ds'

interface EmployeeNotesListProps {
  employeeId: string
  /**
   * The newest notes, as the page loaded them. The page hands the same array to the audit trail,
   * so the notes travel to the browser once.
   */
  notes: EmployeeNoteWithAuthor[]
  /** Whether there are older notes than these. */
  hasMore?: boolean
}

/** The notes on an employee record, newest first, with "Show older notes" past the first page. */
export default function EmployeeNotesList({ employeeId, notes: newestNotes, hasMore = false }: EmployeeNotesListProps) {
  const [olderNotes, setOlderNotes] = useState<EmployeeNoteWithAuthor[]>([])
  const [moreToLoad, setMoreToLoad] = useState<boolean | null>(null)
  const [loadingMore, startLoadingMore] = useTransition()
  // When the page sends a new first page (a note added or removed), the older pages loaded so
  // far no longer join up with it, so they are dropped and loaded again from the new end.
  const [pageBase, setPageBase] = useState(newestNotes)
  if (pageBase !== newestNotes) {
    setPageBase(newestNotes)
    setOlderNotes([])
    setMoreToLoad(null)
  }

  // A note added since the page loaded is in the newest list, so older pages never repeat one.
  const newestIds = new Set(newestNotes.map((note) => note.note_id))
  const notes = [...newestNotes, ...olderNotes.filter((note) => !newestIds.has(note.note_id))]
  const showMore = moreToLoad ?? hasMore

  const loadOlder = () => {
    startLoadingMore(async () => {
      try {
        const result = await getEmployeeNotesPage(employeeId, notes.length)
        if (result.error || !result.data) {
          toast.error(result.error ?? 'The older notes could not be loaded. Please try again.')
          return
        }
        const page = result.data
        setOlderNotes((prev) => [...prev, ...page.notes])
        setMoreToLoad(page.hasMore)
      } catch {
        toast.error('The older notes could not be loaded. Please try again.')
      }
    })
  }

  if (!notes || notes.length === 0) {
    return <Empty size="sm" title="No notes yet" description="Notes about this employee will appear here." />
  }

  return (
    <div className="flow-root">
      <ul role="list" className="-mb-8">
        {notes.map((note, noteIdx) => (
          <li key={note.note_id}>
            <div className="relative pb-8">
              {noteIdx !== notes.length - 1 ? (
                <span className="absolute top-3 sm:top-4 left-3 sm:left-4 -ml-px h-full w-0.5 bg-border" aria-hidden="true" />
              ) : null}
              <div className="relative flex space-x-2 sm:space-x-3">
                <div className="flex-shrink-0">
                  <span className="h-6 w-6 sm:h-8 sm:w-8 rounded-full bg-text-subtle flex items-center justify-center ring-4 sm:ring-8 ring-surface">
                    <Icon name="userCircle" size={12} className="sm:h-5 sm:w-5 text-on-dark" />
                  </span>
                </div>
                <div className="min-w-0 flex-1 pt-0.5 sm:pt-1.5">
                  <div className="text-xs sm:text-sm text-text-muted">
                    <span className="font-medium text-text">{note.author_name}</span>
                    <span className="block sm:inline sm:ml-2 text-text-muted">
                      {formatDateTime(note.created_at)}
                    </span>
                  </div>
                  <p className="mt-1 sm:mt-0.5 text-xs sm:text-sm text-text whitespace-pre-wrap break-words">
                    {note.note_text}
                  </p>
                </div>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {showMore && (
        <div className="mt-6 flex justify-center">
          <Button type="button" variant="secondary" size="sm" onClick={loadOlder} loading={loadingMore}>
            Show older notes
          </Button>
        </div>
      )}
    </div>
  )
}
