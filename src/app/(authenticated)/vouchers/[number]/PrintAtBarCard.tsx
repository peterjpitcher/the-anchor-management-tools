'use client'

import { useEffect, useState } from 'react'
import { Alert, Button, Card, CardBody, CardHeader, toast } from '@/ds'
import { getVoucherPrintState, requestVoucherPrint } from '@/app/actions/voucher-slips'
import {
  describePrintState,
  isPrintRequestActive,
  type VoucherPrintState,
} from '@/lib/vouchers/slip-print-state'

/** How often a waiting request is checked again, in milliseconds. */
const POLL_MS = 15_000

interface PrintAtBarCardProps {
  voucherNumber: string
  /** Why the button cannot be used, or null when it can. Shown in its place ("Add a customer first"). */
  blockedReason: string | null
  initialState: VoucherPrintState | null
}

/** "Print at the bar": asks the till to print this voucher on the bar receipt printer, and shows how the latest request went. */
export function PrintAtBarCard({ voucherNumber, blockedReason, initialState }: PrintAtBarCardProps): React.JSX.Element {
  const [state, setState] = useState<VoucherPrintState | null>(initialState)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const active = isPrintRequestActive(state)

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      void getVoucherPrintState(voucherNumber)
        .then((result) => {
          if (result.success) setState(result.data ?? null)
        })
        .catch(() => {
          // The next tick asks again.
        })
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [active, voucherNumber])

  const handlePrint = async (): Promise<void> => {
    if (busy || active) return
    setBusy(true)
    setError(null)
    try {
      const result = await requestVoucherPrint({ number: voucherNumber })
      if (!result.success) {
        setError(result.error ?? 'Could not send the request to the till.')
        return
      }
      toast.success('Sent to the bar printer')
      const latest = await getVoucherPrintState(voucherNumber)
      setState(latest.success ? (latest.data ?? null) : { state: 'waiting', askedAt: new Date().toISOString() })
    } catch {
      setError('Could not send the request to the till. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const words = describePrintState(state)

  return (
    <Card>
      <CardHeader title="Print at the Bar" subtitle="Prints on the bar receipt printer within about a minute, if the till is on" />
      <CardBody className="space-y-3">
        {blockedReason ? (
          <p className="text-sm text-text-muted" data-testid="print-blocked-reason">
            {blockedReason}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" onClick={() => void handlePrint()} disabled={busy || active} loading={busy}>
              Print at the Bar
            </Button>
            {words && (
              <span className="text-sm text-text" data-testid="print-state" aria-live="polite">
                {words}
              </span>
            )}
          </div>
        )}
        {blockedReason && words && (
          <p className="text-sm text-text-muted" data-testid="print-state">
            Last request: {words}
          </p>
        )}
        {error && <Alert tone="danger">{error}</Alert>}
      </CardBody>
    </Card>
  )
}
