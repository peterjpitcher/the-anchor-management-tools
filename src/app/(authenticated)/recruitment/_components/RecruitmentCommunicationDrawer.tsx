'use client'

import { Badge, Drawer } from '@/ds'
import { messageDeliveryStatusLabel, messageDeliveryStatusTone } from '@/lib/messages/status-ui'
import { ActionFeedbackForm, SUB_LABEL, SubmitButton, formatDateTime, titleCase, type RecruitmentFormAction } from './recruitment-shared'

/** One sent communication, with Retry Send. Loaded the first time a communication is opened. */
export default function RecruitmentCommunicationDrawer({
  open,
  onClose,
  selectedCommunication,
  canSend,
  retryCommunicationFormAction,
}: {
  open: boolean
  onClose: () => void
  selectedCommunication: any
  canSend: boolean
  retryCommunicationFormAction: RecruitmentFormAction
}) {
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={selectedCommunication ? titleCase(selectedCommunication.type) : 'Communication'}
      width="min(720px, 100vw)"
    >
      {selectedCommunication && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            <div>
              <p className={SUB_LABEL}>Channel</p>
              <p>{selectedCommunication.channel}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>Status</p>
              <Badge tone={messageDeliveryStatusTone(selectedCommunication.delivery_status)}>
                {messageDeliveryStatusLabel(selectedCommunication.delivery_status)}
              </Badge>
            </div>
            <div>
              <p className={SUB_LABEL}>Provider</p>
              <p>{selectedCommunication.provider || '-'}</p>
            </div>
            <div>
              <p className={SUB_LABEL}>When</p>
              <p>{formatDateTime(selectedCommunication.sent_at || selectedCommunication.created_at)}</p>
            </div>
          </div>
          <div>
            <p className={SUB_LABEL}>Subject</p>
            <p className="text-sm text-text-strong">{selectedCommunication.subject || '-'}</p>
          </div>
          <div>
            <p className={SUB_LABEL}>Body</p>
            <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-sm border border-border bg-surface-2 p-3 text-sm text-text">
              {selectedCommunication.final_body}
            </pre>
          </div>
          {canSend && (
            <ActionFeedbackForm action={retryCommunicationFormAction} successMessage="Communication retry queued.">
              <input type="hidden" name="communication_id" value={selectedCommunication.id} />
              <SubmitButton variant="secondary">Retry Send</SubmitButton>
            </ActionFeedbackForm>
          )}
        </div>
      )}
    </Drawer>
  )
}
