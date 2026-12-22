'use client'

import { useEffect, useState } from 'react'
import { Button, Card, CardBody, CardHeader, FormFooter, Textarea, toast } from '@/ds'
import { updateCustomerNotes } from '@/app/actions/customers'

interface CustomerNotesCardProps {
  customerId: string
  notes: string | null
}

export function CustomerNotesCard({ customerId, notes }: CustomerNotesCardProps): React.JSX.Element {
  const [savedNotes, setSavedNotes] = useState(notes)
  const [draft, setDraft] = useState(notes ?? '')
  const [isEditing, setIsEditing] = useState(false)
  const [isSaving, setIsSaving] = useState(false)

  // Fresh notes from the server (another save on the page re-renders it).
  useEffect(() => {
    setSavedNotes(notes)
    if (!isEditing) setDraft(notes ?? '')
    // isEditing is read, not watched: only new server data should run this.
  }, [notes])

  async function handleSave() {
    setIsSaving(true)
    try {
      const result = await updateCustomerNotes(customerId, draft)
      if (result.error) {
        toast.error(result.error)
        return
      }
      setSavedNotes(draft.trim() || null)
      setIsEditing(false)
      toast.success('Notes saved')
    } catch {
      toast.error('Failed to save notes')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Internal Notes"
        subtitle="Visible to staff only, not shared with the customer"
        action={
          !isEditing ? (
            <Button size="sm" variant="secondary" onClick={() => setIsEditing(true)}>
              Edit
            </Button>
          ) : undefined
        }
      />
      <CardBody>
        {isEditing ? (
          <div className="space-y-3">
            <Textarea
              rows={4}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Add internal notes about this customer…"
              aria-label="Internal notes"
            />
            <FormFooter>
              <Button
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={() => {
                  setDraft(savedNotes ?? '')
                  setIsEditing(false)
                }}
              >
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={handleSave} loading={isSaving}>
                Save Notes
              </Button>
            </FormFooter>
          </div>
        ) : (
          <p className="text-sm text-text whitespace-pre-wrap">
            {savedNotes || <span className="text-text-soft italic">No notes added</span>}
          </p>
        )}
      </CardBody>
    </Card>
  )
}
