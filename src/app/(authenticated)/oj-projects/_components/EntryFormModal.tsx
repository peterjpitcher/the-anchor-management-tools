'use client'

import { useMemo, useState } from 'react'
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Input,
  Modal,
  Segmented,
  Select,
  Textarea,
  toast,
} from '@/ds'
import {
  createMileageEntry,
  createOneOffCharge,
  createTimeEntry,
  deleteEntry,
  updateEntry,
} from '@/app/actions/oj-projects/entries'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { isProjectSelectableForEntryDate } from '@/lib/oj-projects/retainers'
import { invoiceStatusLabel } from '@/lib/invoices/status-ui'

/**
 * The one add / edit entry form for OJ Projects, used by the overview and the
 * Entries tab (they used to hold two copies that drifted). It also owns the
 * rules that protect invoices:
 *
 * - an invoiced entry cannot change client (the field is locked) or type;
 * - an edit keeps the rates the entry was logged at, unless "reprice" is ticked;
 * - a save or delete that would void a sent invoice asks first.
 */

type EntryType = 'time' | 'mileage' | 'one_off'

export type EntryVendorOption = { id: string; name: string }

const REPLACEMENT_CONFIRMATION_CODE = 'INVOICE_REPLACEMENT_CONFIRMATION_REQUIRED'

export function minutesToHoursInput(minutes: unknown): string {
  const value = Number(minutes || 0)
  if (!Number.isFinite(value) || value <= 0) return ''
  const hours = value / 60
  return Number.isInteger(hours) ? String(hours) : String(Number(hours.toFixed(2)))
}

export function hoursInputToMinutes(value: string): string {
  const hours = Number(value)
  if (!Number.isFinite(hours)) return ''
  return String(Math.round(hours * 60))
}

/** Unbilled, or on an invoice that is still unpaid and not void. */
export function isEntryEditable(entry: any): boolean {
  if (entry.status === 'unbilled') return true
  if (!['billed', 'billing_pending'].includes(String(entry.status))) return false
  if (!entry.invoice_id || !entry.invoice) return false
  const invoiceStatus = String(entry.invoice.status || '')
  if (['paid', 'partially_paid', 'void', 'written_off'].includes(invoiceStatus)) return false
  return true
}

/** Whether changing this entry would void a sent invoice and raise a replacement draft. */
function wouldReplaceSentInvoice(entry: any): boolean {
  return entry?.status !== 'unbilled' && Boolean(entry?.invoice?.invoice_number) && entry?.invoice?.status !== 'draft'
}

function revisionMessage(verb: 'updated' | 'deleted', res: any): string {
  const invoiceRevision = res && 'invoiceRevision' in res ? res.invoiceRevision : undefined
  if (!invoiceRevision) return `Entry ${verb}`
  return invoiceRevision.mode === 'replacement'
    ? `Entry ${verb}; ${invoiceRevision.voided_invoice_number} voided and draft ${invoiceRevision.invoice_number} created`
    : `Entry ${verb}; ${invoiceRevision.invoice_number} recalculated`
}

type FormState = {
  vendor_id: string
  project_id: string
  entry_date: string
  duration_hours: string
  miles: string
  amount_ex_vat: string
  work_type_id: string
  description: string
  internal_notes: string
  billable: boolean
  reprice: boolean
}

function blankForm(vendorId = ''): FormState {
  return {
    vendor_id: vendorId,
    project_id: '',
    entry_date: getTodayIsoDate(),
    duration_hours: '',
    miles: '',
    amount_ex_vat: '',
    work_type_id: '',
    description: '',
    internal_notes: '',
    billable: true,
    reprice: false,
  }
}

function formFromEntry(entry: any): FormState {
  return {
    vendor_id: entry.vendor_id,
    project_id: entry.project && !isProjectSelectableForEntryDate(entry.project, entry.entry_date) ? '' : entry.project_id || '',
    entry_date: entry.entry_date,
    duration_hours: minutesToHoursInput(entry.duration_minutes_raw ?? entry.duration_minutes_rounded),
    miles: entry.miles != null ? String(entry.miles) : '',
    amount_ex_vat: entry.amount_ex_vat_snapshot != null ? String(entry.amount_ex_vat_snapshot) : '',
    work_type_id: entry.work_type_id || '',
    description: entry.description || '',
    internal_notes: entry.internal_notes || '',
    billable: entry.billable ?? true,
    reprice: false,
  }
}

export interface EntryFormModalProps {
  open: boolean
  onClose: () => void
  /** The entry being edited; leave out to log a new one. */
  entry?: any | null
  /** The client a new entry starts on. */
  defaultVendorId?: string
  vendors: EntryVendorOption[]
  projects: any[]
  workTypes: any[]
  /** A distinct id per page, so two forms never share one. */
  formId: string
  /** The client picked in the create form, for pages that remember it. */
  onVendorChange?: (vendorId: string) => void
  onSaved: (result: { vendorId: string; message: string }) => void | Promise<void>
}

/**
 * Mount it with a `key` that changes per entry (and per opening for a new
 * one): the form state is seeded from the props when it mounts.
 */
export function EntryFormModal({
  open,
  onClose,
  entry,
  defaultVendorId = '',
  vendors,
  projects,
  workTypes,
  formId,
  onVendorChange,
  onSaved,
}: EntryFormModalProps): React.ReactElement {
  const isEdit = Boolean(entry)
  const [form, setForm] = useState<FormState>(() => (entry ? formFromEntry(entry) : blankForm(defaultVendorId)))
  const [createType, setCreateType] = useState<EntryType>('time')
  const [saving, setSaving] = useState(false)
  const [confirmReplacement, setConfirmReplacement] = useState<string | null>(null)

  const entryType: EntryType = isEdit ? (entry.entry_type as EntryType) : createType
  const invoiced = isEdit && entry.status !== 'unbilled'
  const linkedInvoiceNumber: string = isEdit ? entry.invoice?.invoice_number || '' : ''
  const linkedInvoiceStatus: string = isEdit ? entry.invoice?.status || '' : ''

  const addableProjects = useMemo(
    () => projects.filter((p: any) => p.status !== 'completed' && p.status !== 'archived'),
    [projects],
  )

  function projectMatches(project: any, vendorId: string, entryDate: string): boolean {
    if (vendorId && project.vendor_id !== vendorId) return false
    return isProjectSelectableForEntryDate(project, entryDate)
  }

  function keepProjectForEntryDate(projectId: string, vendorId: string, entryDate: string): string {
    if (!projectId) return ''
    const project = addableProjects.find((item: any) => item.id === projectId)
    return project && projectMatches(project, vendorId, entryDate) ? projectId : ''
  }

  const projectOptions = addableProjects.filter((p: any) => projectMatches(p, form.vendor_id, form.entry_date))
  const activeWorkTypes = workTypes.filter((w: any) => w.is_active)

  function buildFormData(confirmed: boolean): FormData {
    const fd = new FormData()
    if (isEdit) {
      fd.append('id', entry.id)
      fd.append('entry_type', entry.entry_type)
      if (form.reprice) fd.append('reprice', 'true')
      if (confirmed) fd.append('confirm_invoice_replacement', 'true')
    }
    fd.append('vendor_id', form.vendor_id)
    fd.append('project_id', form.project_id)
    fd.append('entry_date', form.entry_date)
    fd.append('description', form.description)
    fd.append('internal_notes', form.internal_notes)
    fd.append('billable', String(form.billable))
    if (entryType === 'time') {
      fd.append('duration_minutes', hoursInputToMinutes(form.duration_hours))
      if (isEdit || form.work_type_id) fd.append('work_type_id', form.work_type_id)
    } else if (entryType === 'mileage') {
      fd.append('miles', form.miles)
    } else {
      fd.append('amount_ex_vat', form.amount_ex_vat)
    }
    return fd
  }

  async function save(confirmed: boolean): Promise<void> {
    setSaving(true)
    try {
      const fd = buildFormData(confirmed)
      let res: any
      if (isEdit) {
        res = await updateEntry(fd)
      } else if (entryType === 'time') {
        res = await createTimeEntry(fd)
      } else if (entryType === 'mileage') {
        res = await createMileageEntry(fd)
      } else {
        res = await createOneOffCharge(fd)
      }

      if (res?.code === REPLACEMENT_CONFIRMATION_CODE) {
        setConfirmReplacement(String(res.invoiceNumber || linkedInvoiceNumber))
        return
      }
      if (res?.error) throw new Error(res.error)

      setConfirmReplacement(null)
      await onSaved({ vendorId: form.vendor_id, message: isEdit ? revisionMessage('updated', res) : 'Entry created' })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : isEdit ? 'Failed to update entry' : 'Failed to create entry')
    } finally {
      setSaving(false)
    }
  }

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    // Ask before the save rather than after the server refuses it.
    if (isEdit && wouldReplaceSentInvoice(entry)) {
      setConfirmReplacement(linkedInvoiceNumber)
      return
    }
    await save(false)
  }

  const submitLabel = !isEdit
    ? 'Create Entry'
    : linkedInvoiceNumber && invoiced
      ? linkedInvoiceStatus === 'draft'
        ? 'Save and Recalculate Draft'
        : 'Save and Create Replacement Draft'
      : 'Save Changes'

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={isEdit ? 'Edit Entry' : 'New Entry'}
        footer={
          <>
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" form={formId} variant="primary" loading={saving}>
              {submitLabel}
            </Button>
          </>
        }
      >
        <form id={formId} onSubmit={handleSubmit} className="flex flex-col gap-4">
          {isEdit ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Entry Type">
                <Input value={entry.entry_type} disabled />
              </Field>
              <Field label="Date" required>
                <Input
                  type="date"
                  value={form.entry_date}
                  onChange={(e) => {
                    const entryDate = e.target.value
                    setForm({ ...form, entry_date: entryDate, project_id: keepProjectForEntryDate(form.project_id, form.vendor_id, entryDate) })
                  }}
                  required
                />
              </Field>
            </div>
          ) : (
            <Segmented
              options={[
                { id: 'time', label: 'Time' },
                { id: 'mileage', label: 'Mileage' },
                { id: 'one_off', label: 'One-off' },
              ]}
              value={createType}
              onChange={(id) => setCreateType(id as EntryType)}
              size="sm"
              aria-label="Entry type"
            />
          )}

          {isEdit && linkedInvoiceNumber && (
            <Field label="Invoice">
              <Input
                value={`${linkedInvoiceNumber}${linkedInvoiceStatus ? ` (${invoiceStatusLabel(linkedInvoiceStatus)})` : ''}`}
                disabled
              />
            </Field>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field
              label="Client"
              required
              hint={invoiced ? 'An invoiced entry stays with its invoice’s client.' : undefined}
            >
              <Select
                value={form.vendor_id}
                onChange={(e) => {
                  const vendorId = e.target.value
                  if (!isEdit) onVendorChange?.(vendorId)
                  setForm({ ...form, vendor_id: vendorId, project_id: '' })
                }}
                required
                disabled={invoiced}
                options={[
                  { label: 'Select client...', value: '' },
                  ...vendors.map((v) => ({ label: v.name, value: v.id })),
                ]}
              />
            </Field>
            {isEdit ? (
              <Field label="Project">
                <Select
                  value={form.project_id}
                  onChange={(e) => setForm({ ...form, project_id: e.target.value })}
                  options={[
                    { label: 'Current retainer / General Work', value: '' },
                    ...projectOptions.map((p: any) => ({
                      label: `${p.project_code} - ${p.project_name}${p.status === 'paused' ? ' (paused)' : ''}`,
                      value: p.id,
                    })),
                  ]}
                />
              </Field>
            ) : (
              <Field label="Date" required>
                <Input
                  type="date"
                  value={form.entry_date}
                  onChange={(e) => {
                    const entryDate = e.target.value
                    setForm({ ...form, entry_date: entryDate, project_id: keepProjectForEntryDate(form.project_id, form.vendor_id, entryDate) })
                  }}
                  required
                />
              </Field>
            )}
          </div>

          {!isEdit && (
            <Field label="Project">
              <Select
                value={form.project_id}
                onChange={(e) => setForm({ ...form, project_id: e.target.value })}
                options={[
                  { label: 'Current retainer / General Work', value: '' },
                  ...projectOptions.map((p: any) => ({
                    label: `${p.project_code} - ${p.project_name}${p.status === 'paused' ? ' (paused)' : ''}`,
                    value: p.id,
                  })),
                ]}
              />
            </Field>
          )}

          {entryType === 'time' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Duration (hours)" required hint="Up to 24 hours for one entry.">
                <Input
                  type="number"
                  min="0.25"
                  max="24"
                  step="0.25"
                  value={form.duration_hours}
                  onChange={(e) => setForm({ ...form, duration_hours: e.target.value })}
                  placeholder="e.g. 1.5"
                  required
                />
              </Field>
              <Field label="Work Type">
                <Select
                  value={form.work_type_id}
                  onChange={(e) => setForm({ ...form, work_type_id: e.target.value })}
                  options={[
                    { label: 'None', value: '' },
                    ...activeWorkTypes.map((w: any) => ({ label: w.name, value: w.id })),
                  ]}
                />
              </Field>
            </div>
          )}

          {entryType === 'mileage' && (
            <Field label="Miles" required>
              <Input
                type="number"
                min="0.1"
                max="2000"
                step="0.1"
                value={form.miles}
                onChange={(e) => setForm({ ...form, miles: e.target.value })}
                placeholder="e.g. 12.5"
                required
              />
            </Field>
          )}

          {entryType === 'one_off' && (
            <Field label="Amount (ex VAT)" required>
              <Input
                type="number"
                min="0.01"
                max="100000"
                step="0.01"
                value={form.amount_ex_vat}
                onChange={(e) => setForm({ ...form, amount_ex_vat: e.target.value })}
                placeholder="e.g. 150.00"
                required
              />
            </Field>
          )}

          <Field label="Description">
            <Input
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="What was done..."
            />
          </Field>
          <Field label="Internal Notes">
            <Textarea
              value={form.internal_notes}
              onChange={(e) => setForm({ ...form, internal_notes: e.target.value })}
              rows={2}
            />
          </Field>

          <Checkbox
            label="Billable"
            checked={form.billable}
            onChange={(checked) => setForm({ ...form, billable: checked })}
          />

          {isEdit && (
            <Checkbox
              label="Reprice at the client's current rates"
              description="Leave this off to keep the hourly rate, mileage rate and VAT this entry was logged at."
              checked={form.reprice}
              onChange={(checked) => setForm({ ...form, reprice: checked })}
            />
          )}
        </form>
      </Modal>

      <ConfirmDialog
        open={confirmReplacement !== null}
        onClose={() => setConfirmReplacement(null)}
        onConfirm={() => save(true)}
        title="Replace a sent invoice?"
        message={`Invoice ${confirmReplacement ?? ''} has already been sent. Saving this change will void it and create a replacement draft for you to check and send. The client keeps the voided copy they were sent.`}
        confirmLabel="Void and replace"
        tone="danger"
        loading={saving}
      />
    </>
  )
}

export interface EntryDeleteDialogProps {
  /** The entry to delete, or null when the dialog is closed. */
  entry: any | null
  onClose: () => void
  onDeleted: (message: string) => void | Promise<void>
}

/** Delete confirmation that names the invoice it revises, and says plainly when a sent one will be voided. */
export function EntryDeleteDialog({ entry, onClose, onDeleted }: EntryDeleteDialogProps): React.ReactElement {
  const [deleting, setDeleting] = useState(false)
  const invoiceNumber: string = entry?.invoice?.invoice_number || ''
  const replacesSent = wouldReplaceSentInvoice(entry)

  async function handleDelete(): Promise<void> {
    if (!entry) return
    setDeleting(true)
    try {
      const fd = new FormData()
      fd.append('id', entry.id)
      // The dialog has already said a sent invoice will be voided.
      if (replacesSent) fd.append('confirm_invoice_replacement', 'true')
      const res: any = await deleteEntry(fd)
      if (res?.error) throw new Error(res.error)
      await onDeleted(revisionMessage('deleted', res))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete entry')
    } finally {
      setDeleting(false)
    }
  }

  const message = !entry
    ? ''
    : replacesSent
      ? `Delete this entry? Invoice ${invoiceNumber} has already been sent, so it will be voided and a replacement draft created. This cannot be undone.`
      : invoiceNumber && entry.status !== 'unbilled'
        ? `Delete this entry and revise linked invoice ${invoiceNumber}? This cannot be undone.`
        : 'Delete this entry? This cannot be undone.'

  return (
    <ConfirmDialog
      open={entry !== null}
      onClose={onClose}
      onConfirm={handleDelete}
      title="Delete Entry"
      message={message}
      confirmLabel={replacesSent ? 'Delete, void and replace' : 'Delete'}
      tone="danger"
      loading={deleting}
    />
  )
}
