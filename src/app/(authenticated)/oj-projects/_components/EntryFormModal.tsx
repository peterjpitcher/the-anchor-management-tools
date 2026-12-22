'use client'

import type { Dispatch, FormEvent, SetStateAction } from 'react'
import { Button, Checkbox, Field, Input, Modal, Segmented, Select, Textarea } from '@/ds'
import { getTodayIsoDate } from '@/lib/dateUtils'
import { isProjectSelectableForEntryDate } from '@/lib/oj-projects/retainers'
import { invoiceStatusLabel } from '@/lib/invoices/status-ui'

/**
 * The New Entry and Edit Entry dialogs, shared by the OJ Projects overview and the Entries page
 * so both behave the same. Each page keeps its own state and submit handlers.
 */

export type EntryType = 'time' | 'mileage' | 'one_off'

export function createBlankEntryForm(vendorId = '') {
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
  }
}

export type EntryCreateForm = ReturnType<typeof createBlankEntryForm>

export function createBlankEditEntryForm() {
  return {
    id: '',
    entry_type: 'time' as string,
    vendor_id: '',
    project_id: '',
    entry_date: '',
    duration_hours: '',
    miles: '',
    amount_ex_vat: '',
    work_type_id: '',
    description: '',
    internal_notes: '',
    billable: true,
    linked_invoice_id: '',
    linked_invoice_number: '',
    linked_invoice_status: '',
  }
}

export type EntryEditForm = ReturnType<typeof createBlankEditEntryForm>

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

function projectMatchesEntryContext(project: any, vendorId: string, entryDate: string): boolean {
  if (vendorId && project.vendor_id !== vendorId) return false
  return isProjectSelectableForEntryDate(project, entryDate)
}

/** Keeps the chosen project only while it still fits the client and the entry date. */
function keepProjectForEntryDate(addableProjects: any[], projectId: string, vendorId: string, entryDate: string): string {
  if (!projectId) return ''
  const project = addableProjects.find((item: any) => item.id === projectId)
  return project && projectMatchesEntryContext(project, vendorId, entryDate) ? projectId : ''
}

function projectOptions(addableProjects: any[], vendorId: string, entryDate: string) {
  return [
    { label: 'Current retainer / General Work', value: '' },
    ...addableProjects
      .filter((p: any) => projectMatchesEntryContext(p, vendorId, entryDate))
      .map((p: any) => ({
        label: `${p.project_code} - ${p.project_name}${p.status === 'paused' ? ' (paused)' : ''}`,
        value: p.id,
      })),
  ]
}

function workTypeOptions(workTypes: any[]) {
  return [
    { label: 'None', value: '' },
    ...workTypes.filter((w: any) => w.is_active).map((w: any) => ({
      label: w.name,
      value: w.id,
    })),
  ]
}

type SharedProps = {
  open: boolean
  onClose: () => void
  /** The form's id, which the footer submit button names. */
  formId: string
  saving: boolean
  vendors: Array<{ id: string; name: string }>
  workTypes: any[]
  /** Projects an entry can be added to (not completed or archived). */
  addableProjects: any[]
  onSubmit: (event: FormEvent) => void
}

type CreateProps = SharedProps & {
  mode: 'create'
  form: EntryCreateForm
  setForm: Dispatch<SetStateAction<EntryCreateForm>>
  entryType: EntryType
  setEntryType: (type: EntryType) => void
  /** Called when the client is changed, so the page can remember it for the next entry. */
  onVendorChange: (vendorId: string) => void
}

type EditProps = SharedProps & {
  mode: 'edit'
  form: EntryEditForm
  setForm: Dispatch<SetStateAction<EntryEditForm>>
}

export function EntryFormModal(props: CreateProps | EditProps): React.ReactElement {
  return props.mode === 'create' ? <CreateEntryModal {...props} /> : <EditEntryModal {...props} />
}

function CreateEntryModal({
  open,
  onClose,
  formId,
  saving,
  vendors,
  workTypes,
  addableProjects,
  onSubmit,
  form: createForm,
  setForm: setCreateForm,
  entryType: createType,
  setEntryType: setCreateType,
  onVendorChange,
}: CreateProps): React.ReactElement {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New Entry"
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={saving}>
            Create Entry
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={onSubmit} className="flex flex-col gap-4">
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
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Client" required>
            <Select
              value={createForm.vendor_id}
              onChange={(e) => {
                const vendorId = e.target.value
                onVendorChange(vendorId)
                setCreateForm({ ...createForm, vendor_id: vendorId, project_id: '' })
              }}
              required
              options={[
                { label: 'Select client...', value: '' },
                ...vendors.map((v) => ({ label: v.name, value: v.id })),
              ]}
            />
          </Field>
          <Field label="Date" required>
            <Input
              type="date"
              value={createForm.entry_date}
              onChange={(e) => {
                const entryDate = e.target.value
                setCreateForm({
                  ...createForm,
                  entry_date: entryDate,
                  project_id: keepProjectForEntryDate(addableProjects, createForm.project_id, createForm.vendor_id, entryDate),
                })
              }}
              required
            />
          </Field>
        </div>
        <Field label="Project">
          <Select
            value={createForm.project_id}
            onChange={(e) => setCreateForm({ ...createForm, project_id: e.target.value })}
            options={projectOptions(addableProjects, createForm.vendor_id, createForm.entry_date)}
          />
        </Field>
        {createType === 'time' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Duration (hours)" required>
              <Input
                type="number"
                min="0.25"
                step="0.25"
                value={createForm.duration_hours}
                onChange={(e) => setCreateForm({ ...createForm, duration_hours: e.target.value })}
                placeholder="e.g. 1.5"
                required
              />
            </Field>
            <Field label="Work Type">
              <Select
                value={createForm.work_type_id}
                onChange={(e) => setCreateForm({ ...createForm, work_type_id: e.target.value })}
                options={workTypeOptions(workTypes)}
              />
            </Field>
          </div>
        )}
        {createType === 'mileage' && (
          <Field label="Miles" required>
            <Input
              type="number"
              min="0.1"
              step="0.1"
              value={createForm.miles}
              onChange={(e) => setCreateForm({ ...createForm, miles: e.target.value })}
              placeholder="e.g. 12.5"
              required
            />
          </Field>
        )}
        {createType === 'one_off' && (
          <Field label="Amount (ex VAT)" required>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={createForm.amount_ex_vat}
              onChange={(e) => setCreateForm({ ...createForm, amount_ex_vat: e.target.value })}
              placeholder="e.g. 150.00"
              required
            />
          </Field>
        )}
        <Field label="Description">
          <Input
            value={createForm.description}
            onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
            placeholder="What was done..."
          />
        </Field>
        <Field label="Internal Notes">
          <Textarea
            value={createForm.internal_notes}
            onChange={(e) => setCreateForm({ ...createForm, internal_notes: e.target.value })}
            rows={2}
          />
        </Field>
        <Checkbox
          label="Billable"
          checked={createForm.billable}
          onChange={(checked) => setCreateForm({ ...createForm, billable: checked })}
        />
      </form>
    </Modal>
  )
}

function EditEntryModal({
  open,
  onClose,
  formId,
  saving,
  vendors,
  workTypes,
  addableProjects,
  onSubmit,
  form: editForm,
  setForm: setEditForm,
}: EditProps): React.ReactElement {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Edit Entry"
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={saving}>
            {editForm.linked_invoice_number
              ? editForm.linked_invoice_status === 'draft'
                ? 'Save and Recalculate Draft'
                : 'Save and Create Replacement Draft'
              : 'Save Changes'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={onSubmit} className="flex flex-col gap-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Entry Type">
            <Input value={editForm.entry_type} disabled />
          </Field>
          <Field label="Date" required>
            <Input
              type="date"
              value={editForm.entry_date}
              onChange={(e) => {
                const entryDate = e.target.value
                setEditForm({
                  ...editForm,
                  entry_date: entryDate,
                  project_id: keepProjectForEntryDate(addableProjects, editForm.project_id, editForm.vendor_id, entryDate),
                })
              }}
              required
            />
          </Field>
        </div>

        {editForm.linked_invoice_number && (
          <Field label="Invoice">
            <Input
              value={`${editForm.linked_invoice_number}${editForm.linked_invoice_status ? ` (${invoiceStatusLabel(editForm.linked_invoice_status)})` : ''}`}
              disabled
            />
          </Field>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Client" required>
            <Select
              value={editForm.vendor_id}
              onChange={(e) => setEditForm({ ...editForm, vendor_id: e.target.value, project_id: '' })}
              required
              options={[
                { label: 'Select client...', value: '' },
                ...vendors.map((v) => ({ label: v.name, value: v.id })),
              ]}
            />
          </Field>
          <Field label="Project">
            <Select
              value={editForm.project_id}
              onChange={(e) => setEditForm({ ...editForm, project_id: e.target.value })}
              options={projectOptions(addableProjects, editForm.vendor_id, editForm.entry_date)}
            />
          </Field>
        </div>

        {editForm.entry_type === 'time' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Duration (hours)" required>
              <Input
                type="number"
                min="0.25"
                step="0.25"
                value={editForm.duration_hours}
                onChange={(e) => setEditForm({ ...editForm, duration_hours: e.target.value })}
                required
              />
            </Field>
            <Field label="Work Type">
              <Select
                value={editForm.work_type_id}
                onChange={(e) => setEditForm({ ...editForm, work_type_id: e.target.value })}
                options={workTypeOptions(workTypes)}
              />
            </Field>
          </div>
        )}

        {editForm.entry_type === 'mileage' && (
          <Field label="Miles" required>
            <Input
              type="number"
              min="0.1"
              step="0.1"
              value={editForm.miles}
              onChange={(e) => setEditForm({ ...editForm, miles: e.target.value })}
              required
            />
          </Field>
        )}

        {editForm.entry_type === 'one_off' && (
          <Field label="Amount (ex VAT)" required>
            <Input
              type="number"
              min="0.01"
              step="0.01"
              value={editForm.amount_ex_vat}
              onChange={(e) => setEditForm({ ...editForm, amount_ex_vat: e.target.value })}
              required
            />
          </Field>
        )}

        <Field label="Description">
          <Input
            value={editForm.description}
            onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
          />
        </Field>
        <Field label="Internal Notes">
          <Textarea
            value={editForm.internal_notes}
            onChange={(e) => setEditForm({ ...editForm, internal_notes: e.target.value })}
            rows={2}
          />
        </Field>
        <Checkbox
          label="Billable"
          checked={editForm.billable}
          onChange={(checked) => setEditForm({ ...editForm, billable: checked })}
        />
      </form>
    </Modal>
  )
}
