'use client'

import { useCallback, useEffect, useState } from 'react'
import { Alert, Badge, Button, Modal, Select, SubHeading, toast } from '@/ds'
import { getReceiptPackPlan, listReceiptPacks, markReceiptPackSent } from '@/app/actions/receipts'
import { setReceiptsLockDate } from '@/app/actions/receipt-rules'
import { formatDateInLondon } from '@/lib/dateUtils'
import { describeLateCounts } from '@/lib/receipts/packs'
import type { PackListItem, PackPlan } from '@/services/receipts/receiptPacks'

interface AccountantPackDialogProps {
  open: boolean
  onClose: () => void
  canExport: boolean
  isSuperAdmin: boolean
}

type Downloaded = { packId: string | null; recorded: boolean; full: boolean; label: string }
type LockStep = 'none' | 'offer' | 'moved' | 'declined'

function britishDate(isoDate: string): string {
  return formatDateInLondon(isoDate, { day: 'numeric', month: 'long', year: 'numeric' })
}

/** The file name the route gave, or a safe fallback. */
function fileNameFrom(response: Response, fallback: string): string {
  const header = response.headers.get('Content-Disposition') ?? ''
  const match = /filename="?([^";]+)"?/i.exec(header)
  return match?.[1] ?? fallback
}

/**
 * The accountant pack: pick the quarter (the next one by default), see what a download would
 * hold, download it, then mark it sent. Standalone: the receipts header opens it.
 */
export function AccountantPackDialog({ open, onClose, canExport, isSuperAdmin }: AccountantPackDialogProps) {
  const [plan, setPlan] = useState<PackPlan | null>(null)
  const [packs, setPacks] = useState<PackListItem[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [choice, setChoice] = useState<string>('')
  const [downloading, setDownloading] = useState(false)
  const [downloaded, setDownloaded] = useState<Downloaded | null>(null)
  const [marking, setMarking] = useState(false)
  const [sent, setSent] = useState<{ label: string; periodEnd: string } | null>(null)
  const [lockStep, setLockStep] = useState<LockStep>('none')
  const [moving, setMoving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const loadPlan = useCallback(async (value?: string) => {
    setLoading(true)
    setLoadError(null)
    const [year, quarter] = value ? value.split('-').map(Number) : [undefined, undefined]
    const [planResult, listResult] = await Promise.all([getReceiptPackPlan({ year, quarter }), listReceiptPacks()])
    if (planResult.error || !planResult.data) {
      setPlan(null)
      setLoadError(planResult.error ?? 'The next pack could not be worked out.')
    } else {
      setPlan(planResult.data)
      setChoice(`${planResult.data.quarter.year}-${planResult.data.quarter.quarter}`)
    }
    setPacks(listResult.data ?? [])
    setLoading(false)
  }, [])

  useEffect(() => {
    if (!open || !canExport) return
    setDownloaded(null)
    setSent(null)
    setLockStep('none')
    setActionError(null)
    void loadPlan()
  }, [open, canExport, loadPlan])

  if (!canExport) return null

  async function handleDownload() {
    if (!plan) return
    const [year, quarter] = choice.split('-').map(Number)
    setDownloading(true)
    setActionError(null)
    setSent(null)
    setLockStep('none')
    try {
      const response = await fetch('/api/receipts/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year, quarter }),
      })
      if (!response.ok) {
        let message = 'The pack could not be built. Please try again.'
        try {
          const body = await response.json()
          if (typeof body?.error === 'string' && body.error) message = body.error
        } catch {
          // Not JSON: keep the plain message.
        }
        setActionError(message)
        return
      }

      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = fileNameFrom(response, `receipts_q${quarter}_${year}.zip`)
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(objectUrl)

      const packId = response.headers.get('X-Receipts-Pack-Id')
      setDownloaded({
        packId,
        recorded: response.headers.get('X-Receipts-Pack-Recorded') === 'true' && Boolean(packId),
        full: response.headers.get('X-Receipts-Pack-Full') === 'true',
        label: plan.quarter.label,
      })

      const missing = Number(response.headers.get('X-Receipts-Missing-Files') ?? 0)
      if (missing > 0) {
        toast.warning(
          `${missing} file${missing === 1 ? '' : 's'} could not be included. ${missing === 1 ? 'It is' : 'They are'} listed in MISSING_FILES.txt in the pack.`
        )
      } else {
        toast.success('Pack downloaded')
      }
      void loadPlan(choice)
    } catch (error) {
      console.error('Accountant pack download failed', error)
      setActionError('The pack could not be built. Please try again.')
    } finally {
      setDownloading(false)
    }
  }

  async function handleMarkSent() {
    if (!downloaded?.packId) return
    setMarking(true)
    setActionError(null)
    const result = await markReceiptPackSent(downloaded.packId)
    setMarking(false)
    if (result.error || !result.data) {
      setActionError(result.error ?? 'The pack could not be marked as sent.')
      return
    }
    setSent(result.data)
    setLockStep(isSuperAdmin ? 'offer' : 'none')
    void loadPlan()
  }

  async function handleMoveLock() {
    if (!sent) return
    setMoving(true)
    const result = await setReceiptsLockDate(sent.periodEnd)
    setMoving(false)
    if (result.error) {
      setActionError(result.error)
      return
    }
    setLockStep('moved')
    toast.success('Lock date moved')
  }

  const markReady = Boolean(downloaded?.recorded && downloaded.full && downloaded.packId) && !sent
  let markHint: string | null = null
  if (!sent) {
    if (!downloaded) markHint = 'Download the pack first. It can only be marked as sent after a download here.'
    else if (!downloaded.recorded) markHint = 'The pack could not be recorded, so it cannot be marked as sent. Download it again.'
    else if (!downloaded.full) markHint = 'Only a full pack downloaded by a super admin can be marked sent.'
    else if (!isSuperAdmin) markHint = 'Only a super admin can mark a pack as sent.'
  }

  const lateText = plan ? describeLateCounts(plan.late) : ''
  const selectOptions = (plan?.options ?? []).map((option) => ({
    value: `${option.year}-${option.quarter}`,
    label: option.isNext ? `${option.label} (next pack)` : option.label,
  }))

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Accountant pack"
      description="One ZIP: the quarter, plus anything that has changed in quarters already sent."
      size="lg"
      footer={<Button variant="secondary" onClick={onClose}>Close</Button>}
    >
      <div className="space-y-5">
        {loadError ? <Alert tone="danger">{loadError}</Alert> : null}
        {actionError ? <Alert tone="danger">{actionError}</Alert> : null}

        {loading && !plan ? <p className="text-sm text-muted-fg">Working out the next pack...</p> : null}

        {plan ? (
          <section className="space-y-3" aria-label="Next pack">
            <Select
              label="Quarter"
              value={choice}
              options={selectOptions}
              disabled={downloading || loading}
              onChange={(event) => {
                setDownloaded(null)
                void loadPlan(event.target.value)
              }}
            />
            <p className="text-sm">
              {plan.quarter.label}: {plan.paymentCount} payment{plan.paymentCount === 1 ? '' : 's'}. Late additions: {lateText}.
            </p>
            {!isSuperAdmin ? (
              <Alert tone="info" size="sm">
                You can download the pack, but only a super admin gets the expenses, gaming machine duty and claim summary, and only that full pack can be marked as sent.
              </Alert>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button onClick={handleDownload} loading={downloading} disabled={loading}>
                Download pack
              </Button>
              <Button variant="secondary" onClick={handleMarkSent} loading={marking} disabled={!markReady}>
                Mark as sent
              </Button>
            </div>
            {markHint ? <p className="text-sm text-muted-fg">{markHint}</p> : null}
            {sent ? (
              <Alert tone="success" size="sm">
                {sent.label} is marked as sent. Later changes to its payments will come in the next pack as late additions.
              </Alert>
            ) : null}
            {sent && lockStep === 'offer' ? (
              <Alert tone="info" size="sm" title={`Move the lock date to ${britishDate(sent.periodEnd)}?`}>
                <p className="mb-2">Rules and AI will then stop changing payments the accountant already has. Receipts can still be attached.</p>
                <div className="flex gap-2">
                  <Button size="sm" onClick={handleMoveLock} loading={moving}>
                    Yes
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => setLockStep('declined')} disabled={moving}>
                    Not now
                  </Button>
                </div>
              </Alert>
            ) : null}
            {lockStep === 'moved' && sent ? (
              <p className="text-sm text-muted-fg">Lock date is now {britishDate(sent.periodEnd)}.</p>
            ) : null}
          </section>
        ) : null}

        <section aria-label="Past packs" className="space-y-2">
          <SubHeading as="h3">Past packs</SubHeading>
          {packs.length === 0 ? (
            <p className="text-sm text-muted-fg">No packs yet.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {packs.map((pack) => (
                <li key={pack.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>{pack.label}</span>
                  <span className="flex flex-wrap items-center gap-2 text-muted-fg">
                    <Badge tone={pack.status === 'sent' ? 'success' : 'neutral'}>
                      {pack.status === 'sent' ? 'Sent' : 'Draft'}
                    </Badge>
                    {pack.status === 'sent' && pack.sentAt
                      ? `${formatDateInLondon(pack.sentAt, { day: 'numeric', month: 'long', year: 'numeric' })}${pack.sentByName ? ` by ${pack.sentByName}` : ''}`
                      : pack.downloadedAt
                        ? `Downloaded ${formatDateInLondon(pack.downloadedAt, { day: 'numeric', month: 'long', year: 'numeric' })}`
                        : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  )
}
