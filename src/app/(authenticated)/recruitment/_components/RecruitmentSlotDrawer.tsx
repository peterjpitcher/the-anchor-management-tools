'use client'

import { useRouter } from 'next/navigation'
import { Alert, Button, Drawer, Field, FormFooter, Input, Select } from '@/ds'
import { titleCase, SUB_LABEL, formatDateTime, SlotDateTimeInput, ActionStateMessage, SubmitButton, ActionFeedbackForm, type DashboardPermissions, type RecruitmentFormAction } from './recruitment-shared'

/**
 * One interview or trial slot. Split out of RecruitmentDashboardClient and loaded the first time it is opened.
 * The props carry the dashboard's own state and actions under the same names, so the markup is
 * unchanged.
 */
type Props = {
  cancelSlotFormAction: RecruitmentFormAction
  openAppointmentDetail: (appointment: any) => void
  permissions: DashboardPermissions
  restoreSlotFormAction: RecruitmentFormAction
  selectedSlot: any
  selectedSlotAppointment: any
  setSlotDrawerOpen: (open: boolean) => void
  slotDrawerOpen: boolean
  slotUpdateAction: (formData: FormData) => void
  slotUpdateState: unknown
}

export default function RecruitmentSlotDrawer({ cancelSlotFormAction, openAppointmentDetail, permissions, restoreSlotFormAction, selectedSlot, selectedSlotAppointment, setSlotDrawerOpen, slotDrawerOpen, slotUpdateAction, slotUpdateState }: Props) {
  const router = useRouter()
  return (
    <Drawer
      open={slotDrawerOpen && Boolean(selectedSlot)}
      onClose={() => setSlotDrawerOpen(false)}
      title={selectedSlot ? `${titleCase(selectedSlot.type)} Slot` : 'Slot'}
      width="min(620px, 100vw)"
    >
      {selectedSlot && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <p className={SUB_LABEL}>When</p>
              <p>{formatDateTime(selectedSlot.starts_at)}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Status</p>
              <p>{selectedSlot.archived_at ? 'archived' : selectedSlot.status}</p>
            </div>
          </div>
          {permissions.canEdit && !selectedSlot.archived_at && selectedSlot.status === 'open' && (
            <form action={slotUpdateAction} className="space-y-3">
              <input type="hidden" name="slot_id" value={selectedSlot.id} />
              <Field label="Type">
                <Select name="type" defaultValue={selectedSlot.type}>
                  <option value="interview">Interview</option>
                  <option value="trial_shift">Trial shift</option>
                </Select>
              </Field>
              <SlotDateTimeInput name="starts_at" label="Starts" initialValue={selectedSlot.starts_at} />
              <SlotDateTimeInput name="ends_at" label="Ends" initialValue={selectedSlot.ends_at} />
              <Field label="Location">
                <Input name="location" defaultValue={selectedSlot.location} />
              </Field>
              <FormFooter start={<ActionStateMessage state={slotUpdateState} />}>
                <SubmitButton>Save Changes</SubmitButton>
              </FormFooter>
            </form>
          )}
          {!selectedSlot.archived_at && selectedSlot.status === 'booked' && (
            <Alert
              tone="info"
              actions={selectedSlotAppointment ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setSlotDrawerOpen(false)
                    openAppointmentDetail(selectedSlotAppointment)
                  }}
                >
                  Manage Booking
                </Button>
              ) : undefined}
            >
              This slot is booked. Reschedule or cancel the appointment before changing the slot.
            </Alert>
          )}
          {permissions.canEdit && !selectedSlot.archived_at && selectedSlot.status === 'open' && (
            <div className="flex flex-wrap gap-2 border-t border-border pt-3">
              <ActionFeedbackForm
                action={cancelSlotFormAction}
                confirmTitle="Delete Slot"
                confirmTone="danger"
                confirmMessage="Delete this slot? It will no longer be available for booking."
                confirmLabel="Delete"
                successMessage="Slot deleted."
                onSuccess={() => {
                  setSlotDrawerOpen(false)
                  router.refresh()
                }}
              >
                <input type="hidden" name="slot_id" value={selectedSlot.id} />
                <SubmitButton variant="danger">Delete</SubmitButton>
              </ActionFeedbackForm>
            </div>
          )}
          {permissions.canEdit && selectedSlot.archived_at && (
            <div className="flex flex-wrap gap-2 border-t border-border pt-3">
              <ActionFeedbackForm
                action={restoreSlotFormAction}
                confirmTitle="Restore Slot"
                confirmMessage="Restore this slot?"
                confirmLabel="Restore"
                successMessage="Slot restored."
                onSuccess={() => router.refresh()}
              >
                <input type="hidden" name="slot_id" value={selectedSlot.id} />
                <SubmitButton variant="secondary">Restore</SubmitButton>
              </ActionFeedbackForm>
            </div>
          )}
        </div>
      )}
    </Drawer>
  )
}
