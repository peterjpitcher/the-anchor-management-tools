'use client'

import { useEffect, useState } from 'react'
import { Alert, Field, Select } from '@/ds'
import { listClientsForSigning } from '@/app/actions/signing-upload-client'
import { updateDraftDetails } from '@/app/actions/signing-uploads'
import type { ClientOption } from '@/lib/signing/uploads/client-link'
import type { UploadDraft } from '@/lib/signing/uploads/types'

export interface ClientPickerProps {
  draft: UploadDraft
  /** The draft as the server now holds it, after the client was saved. */
  onSaved: (draft: UploadDraft) => void
  /** Someone else changed the draft first. */
  onStale: () => void
  /** Told when this picker starts and stops saving, so the step can hold its own save back. */
  onSavingChange?: (saving: boolean) => void
  /** True while the step is saving the title or brand: two saves on one `updatedAt` would clash. */
  disabled?: boolean
}

const NO_CLIENT = 'No client'

/**
 * Links the document to an OJ Projects client, or to nobody. The choice is saved as soon as it is
 * made. A linked client makes that client's contacts available as signers in step 2 and lists the
 * document on the client's page.
 */
export function ClientPicker({ draft, onSaved, onStale, onSavingChange, disabled }: ClientPickerProps): React.JSX.Element {
  const [clients, setClients] = useState<ClientOption[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    void listClientsForSigning()
      .then((result) => {
        if (cancelled) return
        if (result.error || !result.data) {
          setLoadError('The list of clients could not be loaded. You can still continue without one.')
          return
        }
        setClients(result.data)
      })
      .catch(() => {
        if (!cancelled) setLoadError('The list of clients could not be loaded. You can still continue without one.')
      })
    return () => {
      cancelled = true
    }
  }, [])

  const linkedId = draft.vendorId ?? ''
  const options = [{ value: '', label: NO_CLIENT }, ...(clients ?? []).map((client) => ({ value: client.id, label: client.name }))]
  // A client that has been made inactive since is still the one linked: show it rather than hide it.
  if (clients && linkedId && !clients.some((client) => client.id === linkedId)) {
    options.push({ value: linkedId, label: 'Linked client (no longer active)' })
  }

  async function choose(value: string): Promise<void> {
    setSaveError(null)
    setSaving(true)
    onSavingChange?.(true)
    try {
      const result = await updateDraftDetails({
        draftId: draft.id,
        expectedUpdatedAt: draft.updatedAt,
        vendorId: value === '' ? null : value,
      })
      if (result.code === 'stale') {
        onStale()
        return
      }
      if (result.error || !result.data) {
        setSaveError(result.error?.trim() ? result.error : 'The client could not be saved. Try again.')
        return
      }
      onSaved(result.data.draft)
    } catch {
      setSaveError('The client could not be saved. Try again.')
    } finally {
      setSaving(false)
      onSavingChange?.(false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Field label="Client" hint="Optional. Link this document to a client so it shows on their page and you can pick their contacts as signers.">
        <Select
          value={linkedId}
          options={options}
          disabled={disabled || saving || clients === null || Boolean(draft.sentDocumentId)}
          onChange={(event) => void choose(event.target.value)}
        />
      </Field>
      {loadError && <Alert tone="warning">{loadError}</Alert>}
      {saveError && <Alert tone="danger">{saveError}</Alert>}
    </div>
  )
}
