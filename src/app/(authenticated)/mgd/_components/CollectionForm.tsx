'use client'

import { useEffect, useState } from 'react'
import { Alert, Input, Field, Textarea, toast } from '@/ds'
import { createCollection, updateCollection } from '@/app/actions/mgd'
import type { MgdCollection } from '@/app/actions/mgd'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { mgdDutyForNetTake } from '@/lib/mgd/hmrcFormat'

const MAX_NOTES_LENGTH = 2000

/**
 * Reads a money box: a number of pounds, 0 or more, with at most two decimal places. Returns null
 * for an empty or invalid box, so a blank box is an error rather than £0.
 */
function parseMoney(value: string): number | null {
  const text = value.trim()
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null
  const amount = Number(text)
  return Number.isFinite(amount) ? amount : null
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(amount)
}

/** What the Modal footer needs to draw the submit button. */
export interface CollectionFormStatus {
  saving: boolean
  canSubmit: boolean
}

interface CollectionFormProps {
  /** Existing collection for edit mode; omit for create mode */
  collection?: MgdCollection
  /** Called after successful create/update */
  onSuccess: () => void
  /**
   * The form's id. The form sits in a Modal whose footer holds Cancel and the submit button, and
   * that submit button names the form with `form={formId}`.
   */
  formId: string
  /** Told when saving starts or stops and when the form becomes ready to submit. */
  onStatusChange?: (status: CollectionFormStatus) => void
  /** Whether the return period is locked (submitted/paid) */
  disabled?: boolean
}

export function CollectionForm({
  collection,
  onSuccess,
  formId,
  onStatusChange,
  disabled = false,
}: CollectionFormProps): React.ReactElement {
  const isEdit = !!collection

  const [collectionDate, setCollectionDate] = useState(
    collection?.collection_date ?? ''
  )
  const [netTake, setNetTake] = useState(
    collection ? String(collection.net_take) : ''
  )
  const [vatOnSupplier, setVatOnSupplier] = useState(
    collection ? String(collection.vat_on_supplier) : ''
  )
  const [notes, setNotes] = useState(collection?.notes ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const today = getTodayIsoDate()
  const mgdAmount = mgdDutyForNetTake(parseMoney(netTake) ?? 0)
  const canSubmit = !disabled && !saving && Boolean(collectionDate) && netTake.trim() !== ''

  useEffect(() => {
    onStatusChange?.({ saving, canSubmit })
  }, [saving, canSubmit, onStatusChange])

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    setError(null)

    const parsedNetTake = parseMoney(netTake)
    const parsedVat = parseMoney(vatOnSupplier)
    if (!collectionDate) { setError('Enter the collection date'); return }
    if (collectionDate > getTodayIsoDate()) { setError('The collection date cannot be in the future'); return }
    if (parsedNetTake === null) { setError('Enter the net take in pounds, for example 120.50'); return }
    if (parsedVat === null) { setError('Enter the VAT on supplier in pounds (0 if none)'); return }
    if (notes.trim().length > MAX_NOTES_LENGTH) { setError(`Notes can be at most ${MAX_NOTES_LENGTH} characters`); return }

    setSaving(true)

    try {
      const payload = {
        collection_date: collectionDate,
        net_take: parsedNetTake,
        vat_on_supplier: parsedVat,
        notes: notes.trim() || null,
      }

      const result = isEdit
        ? await updateCollection({ id: collection!.id, ...payload })
        : await createCollection(payload)

      if ('error' in result) {
        setError(result.error)
        return
      }

      toast.success(isEdit ? 'Collection updated' : 'Collection recorded')
      onSuccess()
    } catch {
      setError('Failed to save the collection. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form id={formId} onSubmit={handleSubmit} className="space-y-4">
      {error && <Alert tone="danger">{error}</Alert>}

      <Field label="Collection Date" required>
        <Input
          type="date"
          value={collectionDate}
          onChange={(e) => setCollectionDate(e.target.value)}
          max={today}
          required
          disabled={disabled}
        />
      </Field>

      <Field label="Net Take" required>
        <Input
          type="number"
          step="0.01"
          min="0"
          value={netTake}
          onChange={(e) => setNetTake(e.target.value)}
          icon={<span className="text-text-muted">£</span>}
          placeholder="0.00"
          required
          disabled={disabled}
        />
      </Field>

      <Field label="MGD Due (20%)">
        <Input
          type="text"
          value={formatCurrency(mgdAmount)}
          disabled
          aria-label="MGD amount (calculated)"
        />
      </Field>

      <Field label="VAT on Supplier" required>
        <Input
          type="number"
          step="0.01"
          min="0"
          value={vatOnSupplier}
          onChange={(e) => setVatOnSupplier(e.target.value)}
          icon={<span className="text-text-muted">£</span>}
          placeholder="0.00"
          required
          disabled={disabled}
        />
      </Field>

      <Field label="Notes">
        <Textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={2}
          maxLength={MAX_NOTES_LENGTH}
          placeholder="Optional notes..."
          disabled={disabled}
        />
      </Field>
    </form>
  )
}
