'use client'

import { Button, Checkbox, Drawer, Field, FormFooter, Input, Select, Textarea } from '@/ds'
import { SUB_LABEL, candidateName, profileSummary, todayLocalDateTime, ActionStateMessage, SubmitButton, ActionFeedbackForm, type DashboardPermissions, type RecruitmentFormAction } from './recruitment-shared'

/**
 * One talent-pool candidate: profile, CV, match and erase. Split out of RecruitmentDashboardClient and loaded the first time it is opened.
 * The props carry the dashboard's own state and actions under the same names, so the markup is
 * unchanged.
 */
type Props = {
  candidateUpdateAction: (formData: FormData) => void
  candidateUpdateState: unknown
  cvRetryFormAction: RecruitmentFormAction
  erasureFormAction: RecruitmentFormAction
  matchFormAction: RecruitmentFormAction
  openCv: (candidateId: string) => Promise<void>
  permissions: DashboardPermissions
  postings: any[]
  selectedTalentCandidate: any
  setTalentDrawerOpen: (open: boolean) => void
  talentDrawerOpen: boolean
}

export default function RecruitmentTalentDrawer({ candidateUpdateAction, candidateUpdateState, cvRetryFormAction, erasureFormAction, matchFormAction, openCv, permissions, postings, selectedTalentCandidate, setTalentDrawerOpen, talentDrawerOpen }: Props) {
  return (
    <Drawer
      open={talentDrawerOpen && Boolean(selectedTalentCandidate)}
      onClose={() => setTalentDrawerOpen(false)}
      title={selectedTalentCandidate ? candidateName(selectedTalentCandidate) : 'Candidate'}
      width="min(760px, 100vw)"
    >
      {selectedTalentCandidate && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-3">
              <div>
                <p className={SUB_LABEL}>Candidate</p>
                <p className="text-base font-semibold text-text-strong">{candidateName(selectedTalentCandidate)}</p>
                <p className="text-sm text-text-muted">{selectedTalentCandidate.email || 'No email'}</p>
                <p className="text-sm text-text-muted">{selectedTalentCandidate.phone_e164 || selectedTalentCandidate.phone || 'No phone'}</p>
              </div>
              <div>
                <p className={SUB_LABEL}>CV</p>
                <p className="text-sm text-text">{selectedTalentCandidate.cv_extraction_status?.replaceAll('_', ' ') ?? 'no cv'}</p>
                <p className="mt-1 text-sm text-text-muted">{profileSummary(selectedTalentCandidate) ?? 'No AI profile summary.'}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {selectedTalentCandidate.cv_file_path && (
                  <Button type="button" size="sm" variant="secondary" onClick={() => openCv(selectedTalentCandidate.id)}>
                    Open CV
                  </Button>
                )}
                {permissions.canManage && selectedTalentCandidate.cv_file_path && (
                  <ActionFeedbackForm action={cvRetryFormAction} successMessage="CV retry queued.">
                    <input type="hidden" name="candidate_id" value={selectedTalentCandidate.id} />
                    <SubmitButton variant="secondary">Retry CV</SubmitButton>
                  </ActionFeedbackForm>
                )}
              </div>
              {permissions.canManage && (
                <ActionFeedbackForm action={matchFormAction} className="flex flex-wrap gap-2" successMessage="Candidate matched.">
                  <input type="hidden" name="candidate_id" value={selectedTalentCandidate.id} />
                  <Select name="job_posting_id" className="w-56" aria-label="Posting to match">
                    {postings.map((posting: any) => (
                      <option key={posting.id} value={posting.id}>{posting.title}</option>
                    ))}
                  </Select>
                  <SubmitButton variant="secondary">Match to Posting</SubmitButton>
                </ActionFeedbackForm>
              )}
            </div>

            <form action={candidateUpdateAction} className="space-y-3">
              <input type="hidden" name="candidate_id" value={selectedTalentCandidate.id} />
              <p className={SUB_LABEL}>Profile</p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="First name">
                  <Input name="first_name" defaultValue={selectedTalentCandidate.first_name ?? ''} placeholder="First name" />
                </Field>
                <Field label="Last name">
                  <Input name="last_name" defaultValue={selectedTalentCandidate.last_name ?? ''} placeholder="Last name" />
                </Field>
              </div>
              <Field label="Email">
                <Input name="email" defaultValue={selectedTalentCandidate.email ?? ''} placeholder="Email" />
              </Field>
              <Field label="Phone">
                <Input name="phone" defaultValue={selectedTalentCandidate.phone ?? ''} placeholder="Phone" />
              </Field>
              <Field label="Phone E164">
                <Input name="phone_e164" defaultValue={selectedTalentCandidate.phone_e164 ?? ''} placeholder="Phone E164" />
              </Field>
              <Field label="Location">
                <Input name="location" defaultValue={selectedTalentCandidate.location ?? ''} placeholder="Location" />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Right to work">
                  <Select name="right_to_work_status" defaultValue={selectedTalentCandidate.right_to_work_status ?? 'not_checked'}>
                    <option value="not_checked">Not checked</option>
                    <option value="pending">Pending</option>
                    <option value="verified">Verified</option>
                    <option value="failed">Failed</option>
                  </Select>
                </Field>
                <Field label="Document type">
                  <Select name="right_to_work_document_type" defaultValue={selectedTalentCandidate.right_to_work_document_type ?? ''}>
                    <option value="">Not set</option>
                    <option value="Passport">Passport</option>
                    <option value="Biometric Residence Permit">Biometric Residence Permit</option>
                    <option value="Share Code">Share Code</option>
                    <option value="List A">List A</option>
                    <option value="List B">List B</option>
                    <option value="Other">Other</option>
                  </Select>
                </Field>
              </div>
              <Field label="Right to work checked at">
                <Input name="right_to_work_checked_at" type="datetime-local" defaultValue={todayLocalDateTime(selectedTalentCandidate.right_to_work_checked_at)} />
              </Field>
              <Field label="Recruitment notes">
                <Textarea name="notes" defaultValue={selectedTalentCandidate.notes ?? ''} placeholder="Recruitment notes" rows={3} />
              </Field>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Checkbox name="sms_consent" defaultChecked={selectedTalentCandidate.sms_consent === true} label="SMS consent" />
                <Checkbox name="future_recruitment_consent" defaultChecked={selectedTalentCandidate.future_recruitment_consent === true} label="Future recruitment consent" />
              </div>
              <FormFooter start={<ActionStateMessage state={candidateUpdateState} />}>
                <SubmitButton>Save Changes</SubmitButton>
              </FormFooter>
            </form>
          </div>

          {permissions.canDelete && permissions.isSuperAdmin && !selectedTalentCandidate.anonymised_at && (
            <ActionFeedbackForm
              action={erasureFormAction}
              className="flex flex-wrap gap-2 border-t border-border pt-4"
              confirmTitle="Erase Candidate"
              confirmTone="danger"
              confirmMessage="This permanently anonymises the candidate record. Continue?"
              confirmLabel="Erase"
              successMessage="Candidate erased."
            >
              <input type="hidden" name="candidate_id" value={selectedTalentCandidate.id} />
              <Input name="reason" placeholder="Erasure reason" aria-label="Erasure reason" className="w-64" />
              <SubmitButton variant="danger">Erase</SubmitButton>
            </ActionFeedbackForm>
          )}
        </div>
      )}
    </Drawer>
  )
}
