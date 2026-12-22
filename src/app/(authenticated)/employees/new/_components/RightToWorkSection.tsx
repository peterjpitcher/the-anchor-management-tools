'use client'

import { memo } from 'react'
import { Alert, Card, CardBody, CardHeader, Checkbox, Field, FileButton, Icon, Input, Select, Textarea, toast } from '@/ds'
import { MAX_FILE_SIZE } from '@/lib/constants'
import { RIGHT_TO_WORK_ACCEPT, RIGHT_TO_WORK_TYPE_MESSAGE, isAllowedRightToWorkType } from '@/lib/employees/document-rules'
import type { RightToWorkCheckMethod, RightToWorkDocumentType } from '@/lib/employees/new-employee-setup'
import { useSetupSlice, type SetupSectionProps } from './setup-store'

export const RightToWorkSection = memo(function RightToWorkSection({ store, onChange }: SetupSectionProps) {
  const [rtw, update] = useSetupSlice(store, 'right_to_work', onChange)

  return (
    <div className="space-y-6">
      <Alert tone="info">
        To comply with UK law, employees must provide evidence of their legal right to work. You can add this now or later.
      </Alert>

      <Card>
        <CardHeader title="Right to Work Check" />
        <CardBody className="space-y-4">
          <Checkbox checked={rtw.enabled} onChange={(checked) => update('enabled', checked)} label="Right to Work check completed now" />

          {rtw.enabled && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Check method" required className="sm:col-span-2">
                <Select
                  value={rtw.check_method}
                  onChange={(e) => update('check_method', e.target.value as RightToWorkCheckMethod)}
                  options={[
                    { value: '', label: 'Select method…' },
                    { value: 'manual', label: 'Manual check (original documents)' },
                    { value: 'online', label: 'Online Home Office check (eVisa)' },
                    { value: 'digital', label: 'Digital check (IDSP)' },
                  ]}
                />
              </Field>

              <Field label="Document type" required>
                <Select
                  value={rtw.document_type}
                  onChange={(e) => update('document_type', e.target.value as RightToWorkDocumentType)}
                  options={[
                    { value: '', label: 'Select type…' },
                    { value: 'Passport', label: 'Passport' },
                    { value: 'Biometric Residence Permit', label: 'Biometric Residence Permit' },
                    { value: 'Share Code', label: 'Share Code' },
                    { value: 'List A', label: 'List A (permanent)' },
                    { value: 'List B', label: 'List B (temporary)' },
                    { value: 'Other', label: 'Other' },
                  ]}
                />
              </Field>

              <Field label="Reference (passport no / share code)">
                <Input value={rtw.document_reference} onChange={(e) => update('document_reference', e.target.value)} />
              </Field>

              <Field label="Verification date" required>
                <Input type="date" value={rtw.verification_date} onChange={(e) => update('verification_date', e.target.value)} />
              </Field>

              <Field label="Document expiry date">
                <Input type="date" value={rtw.document_expiry_date} onChange={(e) => update('document_expiry_date', e.target.value)} />
              </Field>

              <Field label="Follow-up date">
                <Input type="date" value={rtw.follow_up_date} onChange={(e) => update('follow_up_date', e.target.value)} />
              </Field>

              <Field
                label="Document photo / scan"
                // The chosen file is named in the hint, so it is read out with the button too.
                hint={`${rtw.document_photo ? `${rtw.document_photo.name}. ` : ''}PDF, JPG or PNG`}
                className="sm:col-span-2"
              >
                {/* The DS file picker. The file is kept and uploaded once the employee exists. */}
                <FileButton
                  id="new-employee-document-photo"
                  accept={RIGHT_TO_WORK_ACCEPT}
                  icon={<Icon name="upload" size={16} />}
                  onFiles={([file]) => {
                    if (!isAllowedRightToWorkType(file.type)) {
                      toast.error(RIGHT_TO_WORK_TYPE_MESSAGE)
                      update('document_photo', null)
                      return
                    }
                    if (file.size >= MAX_FILE_SIZE) {
                      toast.error('File size must be less than 10MB.')
                      update('document_photo', null)
                      return
                    }
                    update('document_photo', file)
                  }}
                >
                  {rtw.document_photo ? 'Choose Another File' : 'Choose File'}
                </FileButton>
              </Field>

              <Field label="Additional details" className="sm:col-span-2">
                <Textarea value={rtw.document_details} onChange={(e) => update('document_details', e.target.value)} rows={3} />
              </Field>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  )
})
