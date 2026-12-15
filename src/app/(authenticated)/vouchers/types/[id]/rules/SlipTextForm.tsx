'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, Card, CardBody, CardHeader, FormFooter, Textarea, toast } from '@/ds'
import { updateVoucherTypeSlipText } from '@/app/actions/voucher-slips'
import { SLIP_TEXT_MAX, parseSlipText } from '@/lib/vouchers/slip-text'

interface SlipTextFormProps {
  typeId: string
  displayTitle: string
  initialText: string | null
}

/** The words printed under the prize on a receipt-printer slip. Its own card and Save, apart from the till rules. */
export function SlipTextForm({ typeId, displayTitle, initialText }: SlipTextFormProps): React.JSX.Element {
  const router = useRouter()
  const [text, setText] = useState(initialText ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const checked = parseSlipText(text)
  const empty = text.trim() === ''

  async function save(): Promise<void> {
    setError(null)
    if (!checked.ok) {
      setError(checked.error)
      return
    }
    setSaving(true)
    try {
      const result = await updateVoucherTypeSlipText({ typeId, slipText: checked.value })
      if (result.error) {
        setError(result.error)
        return
      }
      toast.success(checked.value ? 'Slip words saved' : 'Slip words cleared')
      router.refresh()
    } catch {
      setError('Could not save the words. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Words on the printed slip"
        subtitle={`What a ${displayTitle} slip says it covers, under the prize.`}
      />
      <CardBody className="space-y-3">
        <Textarea
          label="Words on the printed slip"
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={3}
          maxLength={SLIP_TEXT_MAX + 40}
          error={checked.ok ? undefined : checked.error}
          hint="Plain words, as the customer will read them on the receipt."
        />
        <p className="text-sm text-text-muted" aria-live="polite" data-testid="slip-text-counter">
          {text.trim().length} of {SLIP_TEXT_MAX} characters
        </p>
        {empty && (
          <Alert tone="warning" title="No words yet">
            This voucher cannot be made at the till or printed on a slip until it has words for the slip.
          </Alert>
        )}
        {error && <Alert tone="danger">{error}</Alert>}
        <FormFooter>
          <Button
            variant="primary"
            onClick={() => void save()}
            loading={saving}
            disabled={saving || !checked.ok}
          >
            Save Slip Words
          </Button>
        </FormFooter>
      </CardBody>
    </Card>
  )
}
