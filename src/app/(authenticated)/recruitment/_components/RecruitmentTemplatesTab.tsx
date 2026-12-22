'use client'

import { Badge, Card, CardBody, CardHeader, Checkbox, Empty, Field, FormFooter, Input, Select, Textarea } from '@/ds'
import { RECRUITMENT_TEMPLATE_TONE } from '../_shared/status-ui'
import { ActionStateMessage, SubmitButton, formatDateTime } from './recruitment-shared'

/** The Templates tab. Loaded only when the tab is opened. */
export default function RecruitmentTemplatesTab({
  templates,
  templateAction,
  templateState,
  canManage,
}: {
  templates: any[]
  templateAction: (formData: FormData) => void
  templateState: unknown
  canManage: boolean
}) {
  return (
      <Card>
        <CardHeader title="Email Templates" />
        <CardBody className="space-y-4">
          {templates.length === 0 && (
            <Empty size="sm" title="No templates yet" />
          )}
          {templates.map((template: any) => (
            <Card key={template.id} variant="secondary">
            <form action={templateAction}>
              <input type="hidden" name="id" value={template.id} />
              <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
                <Field label="Type">
                  <Select name="type" defaultValue={template.type}>
                    <option value="interview_invite">Interview invite</option>
                    <option value="concerns_follow_up">Concerns follow-up</option>
                    <option value="trial_invite">Trial invite</option>
                    <option value="rejection">Rejection</option>
                    <option value="already_considered">Already considered</option>
                    <option value="offer">Offer</option>
                    <option value="interview_confirmation">Interview confirmation</option>
                    <option value="trial_confirmation">Trial confirmation</option>
                    <option value="reminder">Reminder</option>
                    <option value="manager_alert">Manager alert</option>
                  </Select>
                </Field>
                <Field label="Subject" className="md:col-span-3">
                  <Input name="subject" defaultValue={template.subject} />
                </Field>
                <div className="md:col-span-4">
                  <Field label="Body">
                    <Textarea name="body" defaultValue={template.body} rows={6} />
                  </Field>
                </div>
                <Checkbox name="is_active" defaultChecked={template.is_active === true} label="Active" />
                <input type="hidden" name="is_active" value="false" />
                <FormFooter
                  className="md:col-span-4"
                  start={
                    <span className="flex flex-wrap items-center gap-3">
                      <Badge tone={RECRUITMENT_TEMPLATE_TONE[template.is_active ? 'active' : 'inactive']}>{template.is_active ? 'active' : 'inactive'}</Badge>
                      <span className="text-xs text-text-muted">Updated {formatDateTime(template.updated_at)}</span>
                    </span>
                  }
                >
                  {canManage && <SubmitButton>Save Changes</SubmitButton>}
                </FormFooter>
              </div>
            </form>
            </Card>
          ))}
          <ActionStateMessage state={templateState} />
        </CardBody>
      </Card>
  )
}
