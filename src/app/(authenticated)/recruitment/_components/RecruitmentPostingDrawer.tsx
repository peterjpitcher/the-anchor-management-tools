'use client'

import { Checkbox, Drawer, Field, FormFooter, Input, Select, Textarea } from '@/ds'
import { SUB_LABEL, dateInputValue, formatDateOnly, postingVisibilityText, ActionStateMessage, SubmitButton, type DashboardPermissions } from './recruitment-shared'

/**
 * One posting: edit, duplicate and see its applications. Split out of RecruitmentDashboardClient and loaded the first time it is opened.
 * The props carry the dashboard's own state and actions under the same names, so the markup is
 * unchanged.
 */
type Props = {
  permissions: DashboardPermissions
  postingDrawerOpen: boolean
  postingDuplicateAction: (formData: FormData) => void
  postingDuplicateState: unknown
  postingUpdateAction: (formData: FormData) => void
  postingUpdateState: unknown
  postings: any[]
  selectedPosting: any
  setPostingDrawerOpen: (open: boolean) => void
}

export default function RecruitmentPostingDrawer({ permissions, postingDrawerOpen, postingDuplicateAction, postingDuplicateState, postingUpdateAction, postingUpdateState, postings, selectedPosting, setPostingDrawerOpen }: Props) {
  return (
    <Drawer
      open={postingDrawerOpen && Boolean(selectedPosting)}
      onClose={() => setPostingDrawerOpen(false)}
      title={selectedPosting ? selectedPosting.title : 'Posting Detail'}
      width="min(760px, 100vw)"
    >
      {selectedPosting && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-5">
            <div>
              <p className={SUB_LABEL}>Status</p>
              <p className="text-text-strong">{selectedPosting.status}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Visibility</p>
              <p className="text-text-strong">{postingVisibilityText(selectedPosting)}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Version</p>
              <p className="text-text-strong">v{selectedPosting.version}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Openings</p>
              <p className="text-text-strong">{selectedPosting.positions_available ?? 1}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Closes</p>
              <p className="text-text-strong">{formatDateOnly(selectedPosting.application_closing_date)}</p>
            </div>
          </div>

          {permissions.canEdit ? (
            <form action={postingUpdateAction} className="space-y-3">
              <input type="hidden" name="id" value={selectedPosting.id} />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Job title">
                  <Input name="title" defaultValue={selectedPosting.title} required />
                </Field>
                <Field label="Website slug" hint="Used by the website URL and application form.">
                  <Input name="slug" defaultValue={selectedPosting.slug} required />
                </Field>
                <Field label="Role type">
                  <Select name="role_type" defaultValue={selectedPosting.role_type}>
                    <option value="bar">Bar</option>
                    <option value="kitchen">Kitchen</option>
                    <option value="either">Either</option>
                    <option value="management">Management</option>
                    <option value="other">Other</option>
                  </Select>
                </Field>
                <Field label="Employment type">
                  <Select name="employment_type" defaultValue={selectedPosting.employment_type}>
                    <option value="full_time">Full time</option>
                    <option value="part_time">Part time</option>
                    <option value="casual">Casual</option>
                  </Select>
                </Field>
                <Field label="Status" hint="Only open and public postings show on the website.">
                  <Select name="status" defaultValue={selectedPosting.status}>
                    <option value="draft">Draft</option>
                    <option value="open">Open</option>
                    <option value="closed">Closed</option>
                    <option value="archived">Archived</option>
                  </Select>
                </Field>
                <Field label="Positions available">
                  <Input
                    name="positions_available"
                    type="number"
                    min="1"
                    defaultValue={selectedPosting.positions_available ?? 1}
                  />
                </Field>
                <Field label="Application closing date" hint="The last date applicants can apply. After this date it drops off the website.">
                  <Input
                    name="application_closing_date"
                    type="date"
                    defaultValue={dateInputValue(selectedPosting.application_closing_date)}
                  />
                </Field>
              </div>
              <Field label="Website description">
                <Textarea name="description" defaultValue={selectedPosting.description} required rows={5} />
              </Field>
              <Field label="Website requirements">
                <Textarea name="requirements" defaultValue={selectedPosting.requirements} required rows={5} />
              </Field>
              <Field label="AI scoring notes" hint="Internal guidance only. Applicants do not see this.">
                <Textarea
                  name="ai_scoring_notes"
                  defaultValue={selectedPosting.ai_scoring_notes ?? ''}
                  rows={5}
                />
              </Field>
              <Checkbox name="is_public" defaultChecked={selectedPosting.is_public === true} label="Public on website" />
              <input type="hidden" name="is_public" value="false" />
              <FormFooter start={<ActionStateMessage state={postingUpdateState} />}>
                <SubmitButton>Save Changes</SubmitButton>
              </FormFooter>
            </form>
          ) : (
            <div className="space-y-3 text-sm text-text">
              <div>
                <p className={SUB_LABEL}>Description</p>
                <p className="whitespace-pre-wrap">{selectedPosting.description}</p>
              </div>
              <div>
                <p className={SUB_LABEL}>Requirements</p>
                <p className="whitespace-pre-wrap">{selectedPosting.requirements}</p>
              </div>
              {selectedPosting.ai_scoring_notes && (
                <div>
                  <p className={SUB_LABEL}>AI scoring notes</p>
                  <p className="whitespace-pre-wrap">{selectedPosting.ai_scoring_notes}</p>
                </div>
              )}
            </div>
          )}

          {permissions.canCreate && (
            <form action={postingDuplicateAction} className="border-t border-border pt-4">
              <input type="hidden" name="id" value={selectedPosting.id} />
              <div className="flex flex-wrap items-center gap-3">
                <SubmitButton variant="secondary">Duplicate Posting</SubmitButton>
                <ActionStateMessage state={postingDuplicateState} />
              </div>
              <p className="mt-2 text-xs text-text-muted">Creates a private draft copy with a new slug.</p>
            </form>
          )}
        </div>
      )}
    </Drawer>
  )
}
