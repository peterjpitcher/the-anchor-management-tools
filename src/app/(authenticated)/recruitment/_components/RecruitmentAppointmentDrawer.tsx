'use client'

import { Card, Checkbox, Drawer, Field, FormFooter, Input, Select, Textarea } from '@/ds'
import { titleCase, SUB_LABEL, formatDateTime, candidateName, ActionStateMessage, SubmitButton, ActionFeedbackForm, type DashboardPermissions, type RecruitmentFormAction } from './recruitment-shared'

/**
 * One booked interview or trial: outcome, reschedule, scorecard. Split out of RecruitmentDashboardClient and loaded the first time it is opened.
 * The props carry the dashboard's own state and actions under the same names, so the markup is
 * unchanged.
 */
type Props = {
  appointmentDrawerOpen: boolean
  archiveAppointmentFormAction: RecruitmentFormAction
  cancelAppointmentFormAction: RecruitmentFormAction
  permissions: DashboardPermissions
  rescheduleAppointmentFormAction: RecruitmentFormAction
  restoreAppointmentFormAction: RecruitmentFormAction
  scorecardAction: (formData: FormData) => void
  scorecardState: unknown
  scorecards: any[]
  selectedAppointment: any
  setAppointmentDrawerOpen: (open: boolean) => void
  slots: any[]
  submitOutcomeForm: (formData: FormData) => Promise<void>
}

export default function RecruitmentAppointmentDrawer({ appointmentDrawerOpen, archiveAppointmentFormAction, cancelAppointmentFormAction, permissions, rescheduleAppointmentFormAction, restoreAppointmentFormAction, scorecardAction, scorecardState, scorecards, selectedAppointment, setAppointmentDrawerOpen, slots, submitOutcomeForm }: Props) {
  return (
    <Drawer
      open={appointmentDrawerOpen && Boolean(selectedAppointment)}
      onClose={() => setAppointmentDrawerOpen(false)}
      title={selectedAppointment ? candidateName(selectedAppointment.candidate) : 'Appointment'}
      width="min(760px, 100vw)"
    >
      {selectedAppointment && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            <div>
              <p className={SUB_LABEL}>Type</p>
              <p>{selectedAppointment.type?.replaceAll('_', ' ')}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>When</p>
              <p>{formatDateTime(selectedAppointment.scheduled_start)}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Status</p>
              <p>{selectedAppointment.archived_at ? 'archived' : selectedAppointment.status}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Calendar</p>
              <p>{selectedAppointment.calendar_sync_status}</p>
            </div>
          </div>

          {permissions.canEdit && (
            <form action={submitOutcomeForm} className="grid grid-cols-1 gap-3 md:grid-cols-4">
              <input type="hidden" name="appointment_id" value={selectedAppointment.id} />
              <Field label="Outcome">
                <Select name="status" defaultValue={selectedAppointment.status}>
                  <option value="scheduled">Scheduled</option>
                  <option value="completed">Completed</option>
                  <option value="no_show">No-show</option>
                  <option value="cancelled">Cancelled</option>
                </Select>
              </Field>
              <Field label="Rating">
                <Select name="outcome_rating" defaultValue={selectedAppointment.outcome_rating ?? ''}>
                  <option value="">Rating</option>
                  <option value="1">1</option>
                  <option value="2">2</option>
                  <option value="3">3</option>
                  <option value="4">4</option>
                  <option value="5">5</option>
                </Select>
              </Field>
              <div className="flex items-end md:h-full">
                <div className="flex h-input-h items-center">
                  <Checkbox name="meal_provided" defaultChecked={selectedAppointment.meal_provided === true} label="Meal provided" />
                </div>
              </div>
              <div className="md:col-span-4">
                <Field label="Notes">
                  <Textarea name="outcome" defaultValue={selectedAppointment.outcome ?? ''} rows={3} />
                </Field>
              </div>
              <FormFooter className="md:col-span-4">
                <SubmitButton>Save Outcome</SubmitButton>
              </FormFooter>
            </form>
          )}

          {permissions.canEdit && (
            <form action={scorecardAction} className="space-y-3 border-t border-border pt-4">
              <input type="hidden" name="appointment_id" value={selectedAppointment.id} />
              <p className={SUB_LABEL}>Scorecard</p>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {['experience', 'attitude', 'availability'].map(label => (
                  <div key={label} className="space-y-2">
                    <Field label={`${titleCase(label)} rating`}>
                      <Select name={`${label}_rating`} defaultValue="">
                        <option value="">-</option>
                        <option value="1">1</option>
                        <option value="2">2</option>
                        <option value="3">3</option>
                        <option value="4">4</option>
                        <option value="5">5</option>
                      </Select>
                    </Field>
                    <Textarea name={`${label}_notes`} placeholder="Notes" aria-label={`${titleCase(label)} notes`} rows={2} />
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Field label="Overall rating">
                  <Select name="overall_rating" defaultValue="">
                    <option value="">-</option>
                    <option value="1">1</option>
                    <option value="2">2</option>
                    <option value="3">3</option>
                    <option value="4">4</option>
                    <option value="5">5</option>
                  </Select>
                </Field>
                <Field label="Recommendation">
                  <Select name="recommendation" defaultValue="no_decision">
                    <option value="no_decision">No decision</option>
                    <option value="hire">Hire</option>
                    <option value="hold">Hold</option>
                    <option value="reject">Reject</option>
                    <option value="rebook">Rebook</option>
                  </Select>
                </Field>
              </div>
              <Textarea name="comments" label="Comments" placeholder="Scorecard comments" rows={3} />
              <FormFooter start={<ActionStateMessage state={scorecardState} />}>
                <SubmitButton variant="secondary">Save Scorecard</SubmitButton>
              </FormFooter>
            </form>
          )}

          <div className="space-y-2">
            <p className={SUB_LABEL}>Scorecards</p>
            {scorecards.filter((scorecard: any) => scorecard.appointment_id === selectedAppointment.id).map((scorecard: any) => (
              <Card key={scorecard.id} variant="secondary" padding="sm">
                <p className="text-sm font-medium">{scorecard.recommendation?.replaceAll('_', ' ')} · {scorecard.overall_rating ?? '-'}/5</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-text-muted">{scorecard.comments || 'No comments'}</p>
              </Card>
            ))}
          </div>

          {permissions.canEdit && (
            <div className="flex flex-wrap gap-2 border-t border-border pt-3">
              <ActionFeedbackForm action={rescheduleAppointmentFormAction} className="flex flex-wrap gap-2" successMessage="Appointment rescheduled.">
                <input type="hidden" name="appointment_id" value={selectedAppointment.id} />
                <Select name="slot_id" className="w-56" aria-label="Reschedule slot">
                  {slots.filter((slot: any) => !slot.archived_at && slot.status === 'open' && slot.type === selectedAppointment.type).map((slot: any) => (
                    <option key={slot.id} value={slot.id}>{formatDateTime(slot.starts_at)}</option>
                  ))}
                </Select>
                <SubmitButton variant="secondary">Reschedule</SubmitButton>
              </ActionFeedbackForm>
              <ActionFeedbackForm
                action={cancelAppointmentFormAction}
                className="flex flex-wrap gap-2"
                confirmTitle="Cancel Appointment"
                confirmTone="danger"
                confirmMessage="Cancel this appointment and notify the candidate if configured?"
                confirmLabel="Cancel Appointment"
                cancelLabel="Keep Appointment"
                successMessage="Appointment cancelled."
              >
                <input type="hidden" name="appointment_id" value={selectedAppointment.id} />
                <Input name="reason" placeholder="Cancel reason" aria-label="Cancel reason" className="w-44" />
                <SubmitButton variant="secondary">Cancel Appointment</SubmitButton>
              </ActionFeedbackForm>
              <ActionFeedbackForm
                action={selectedAppointment.archived_at ? restoreAppointmentFormAction : archiveAppointmentFormAction}
                confirmTitle={selectedAppointment.archived_at ? 'Restore Appointment' : 'Archive Appointment'}
                confirmMessage={selectedAppointment.archived_at ? 'Restore this appointment?' : 'Archive this appointment?'}
                confirmLabel={selectedAppointment.archived_at ? 'Restore' : 'Archive'}
                successMessage={selectedAppointment.archived_at ? 'Appointment restored.' : 'Appointment archived.'}
              >
                <input type="hidden" name="appointment_id" value={selectedAppointment.id} />
                <SubmitButton variant="secondary">{selectedAppointment.archived_at ? 'Restore' : 'Archive'}</SubmitButton>
              </ActionFeedbackForm>
            </div>
          )}
        </div>
      )}
    </Drawer>
  )
}
