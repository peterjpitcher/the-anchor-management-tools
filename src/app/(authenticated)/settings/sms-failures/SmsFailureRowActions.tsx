'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button, ConfirmDialog, toast } from '@/ds'
import { dismissSmsFailureFromForm, retrySmsFailureFromForm } from './actions'

function formFor(messageId: string): FormData {
  const formData = new FormData()
  formData.set('message_id', messageId)
  return formData
}

/**
 * Retry and Dismiss for one failed text. Retry sends a real SMS to a guest, so it asks first, and
 * both say what happened rather than reloading silently.
 */
export function SmsFailureRowActions({
  messageId,
  layout = 'table',
}: {
  messageId: string
  layout?: 'table' | 'card'
}) {
  const router = useRouter()
  const [confirmRetry, setConfirmRetry] = useState(false)
  const [busy, setBusy] = useState<'retry' | 'dismiss' | null>(null)

  const run = async (kind: 'retry' | 'dismiss') => {
    setBusy(kind)
    try {
      const action = kind === 'retry' ? retrySmsFailureFromForm : dismissSmsFailureFromForm
      const result = await action(formFor(messageId))
      if (result?.error) {
        toast.error(result.error)
        return
      }
      toast.success(kind === 'retry' ? 'Text sent again' : 'Failure dismissed')
      setConfirmRetry(false)
      router.refresh()
    } catch {
      toast.error(kind === 'retry' ? 'Failed to retry the text' : 'Failed to dismiss the failure')
    } finally {
      setBusy(null)
    }
  }

  const card = layout === 'card'
  return (
    <>
      <Button
        type="button"
        size={card ? 'sm' : 'xs'}
        variant="secondary"
        fullWidth={card}
        disabled={busy !== null}
        onClick={() => setConfirmRetry(true)}
      >
        Retry
      </Button>
      <Button
        type="button"
        size={card ? 'sm' : 'xs'}
        variant="ghost"
        fullWidth={card}
        loading={busy === 'dismiss'}
        disabled={busy !== null}
        onClick={() => void run('dismiss')}
      >
        Dismiss
      </Button>
      <ConfirmDialog
        open={confirmRetry}
        onClose={() => {
          if (busy !== 'retry') setConfirmRetry(false)
        }}
        onConfirm={() => run('retry')}
        title="Send this text again?"
        message="The same message goes to the guest's phone now. The usual SMS limits and quiet hours still apply."
        confirmLabel="Send Again"
        loading={busy === 'retry'}
        closeOnConfirm={false}
      />
    </>
  )
}
