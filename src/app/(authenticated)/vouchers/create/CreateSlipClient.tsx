'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Badge, Button, Card, CardBody, CardHeader, Checkbox, Fieldset, FormFooter, Input, Radio, toast } from '@/ds'
import { createSlipVoucher, requestVoucherPrint, type SlipCreateContext } from '@/app/actions/voucher-slips'
import { quickAddCustomerForVoucher, searchCustomersForVoucher } from '@/app/actions/vouchers'
import type { VoucherCustomerHit } from '@/app/actions/vouchers'
import { formatDateFull, formatTime12Hour, shiftIsoDate } from '@/lib/dateUtils'
import { formatPence } from '../_shared/voucher-ui'

const DAY_CHOICES = [30, 60, 90] as const
type Days = (typeof DAY_CHOICES)[number]

interface CreateSlipClientProps {
  context: SlipCreateContext
  /** Whether this user may open a voucher's page (vouchers:manage). Without it the made voucher is shown here. */
  canOpenVoucher?: boolean
}

/** A voucher made here by someone who cannot open its page: shown on this screen, with its own Print at the bar. */
interface MadeHere {
  number: string
  printRequested: boolean
  printFailed: boolean
}

export function CreateSlipClient({ context, canOpenVoucher = true }: CreateSlipClientProps): React.JSX.Element {
  const router = useRouter()
  const [typeId, setTypeId] = useState('')
  const [customer, setCustomer] = useState<{ id: string; name: string } | null>(null)
  const [customerQuery, setCustomerQuery] = useState('')
  const [customerHits, setCustomerHits] = useState<VoucherCustomerHit[]>([])
  const [quickAddOpen, setQuickAddOpen] = useState(false)
  const [quickAddName, setQuickAddName] = useState('')
  const [quickAddMobile, setQuickAddMobile] = useState('')
  const [quickAddBusy, setQuickAddBusy] = useState(false)
  const [quickAddError, setQuickAddError] = useState<string | null>(null)
  const [eventId, setEventId] = useState<string | null>(null)
  const [freeText, setFreeText] = useState('')
  const [days, setDays] = useState<Days>(30)
  const [printAtBar, setPrintAtBar] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  // One key for this form: every press sends it, so a retry after a dropped connection cannot make a second voucher.
  const [createKey] = useState(() => crypto.randomUUID())
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [made, setMade] = useState<MadeHere | null>(null)
  const [printBusy, setPrintBusy] = useState(false)
  const [printError, setPrintError] = useState<string | null>(null)
  const customerTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (customerTimer.current) clearTimeout(customerTimer.current)
    if (customerQuery.trim().length < 2) {
      setCustomerHits([])
      return
    }
    customerTimer.current = setTimeout(() => {
      void searchCustomersForVoucher(customerQuery)
        .then((result) => {
          if (result.data) setCustomerHits(result.data)
        })
        .catch(() => {
          // A failed search shows no hits; the next keystroke searches again.
        })
    }, 300)
    return () => {
      if (customerTimer.current) clearTimeout(customerTimer.current)
    }
  }, [customerQuery])

  const selectedEvent = context.events.find((event) => event.id === eventId) ?? null
  const wonAtLabel = freeText.trim()
  const wonAtReady = Boolean(selectedEvent) || wonAtLabel !== ''
  const useByIso = useMemo(() => shiftIsoDate(context.todayIso, days), [context.todayIso, days])
  const ready = Boolean(typeId && customer && wonAtReady && useByIso)

  const handleQuickAdd = async (): Promise<void> => {
    if (quickAddBusy) return
    setQuickAddBusy(true)
    setQuickAddError(null)
    const result = await quickAddCustomerForVoucher({ name: quickAddName, mobile: quickAddMobile })
    setQuickAddBusy(false)
    if (result.error || !result.data) {
      setQuickAddError(result.error || 'Could not add the customer')
      return
    }
    setCustomer({ id: result.data.id, name: result.data.name })
    setQuickAddOpen(false)
    setQuickAddName('')
    setQuickAddMobile('')
    setCustomerQuery('')
    setCustomerHits([])
  }

  const handleCreate = async (): Promise<void> => {
    if (!ready || !customer || submitting) return
    setSubmitting(true)
    setErrorMessage(null)
    let moved = false
    try {
      const result = await createSlipVoucher({
        createKey,
        typeId,
        customerId: customer.id,
        eventId: eventId ?? null,
        wonAtLabel: wonAtLabel || null,
        days,
        printAtBar,
      })
      if (result.error || !result.data) {
        setErrorMessage(result.error ?? 'Could not make the voucher.')
        return
      }
      // The button stays disabled: the voucher exists.
      moved = true
      if (!canOpenVoucher) {
        // Someone who can make vouchers but not manage them cannot open the voucher's page (found in review,
        // 16 December 2026), so the voucher is shown here, with a Print at the bar of its own.
        setMade({
          number: result.data.voucherNumber,
          printRequested: result.data.printRequested,
          printFailed: Boolean(result.data.printWarning),
        })
        return
      }
      if (result.data.printWarning) toast.error(result.data.printWarning)
      else toast.success(`${result.data.voucherNumber} made${result.data.printRequested ? ' and sent to the bar printer' : ''}`)
      router.push(`/vouchers/${encodeURIComponent(result.data.voucherNumber)}`)
    } catch {
      setErrorMessage('The connection dropped. Press Create again: it will not make a second voucher.')
    } finally {
      if (!moved) setSubmitting(false)
    }
  }

  const handlePrintMade = async (): Promise<void> => {
    if (!made || printBusy) return
    setPrintBusy(true)
    setPrintError(null)
    try {
      const result = await requestVoucherPrint({ number: made.number })
      if (result.error) setPrintError(result.error)
      else setMade({ ...made, printRequested: true, printFailed: false })
    } catch {
      setPrintError('The connection dropped. Press Print at the bar again.')
    } finally {
      setPrintBusy(false)
    }
  }

  if (made) {
    return (
      <div data-touch-targets="" className="space-y-6">
        <Alert
          tone={made.printFailed ? 'warning' : 'success'}
          title={`${made.number} made`}
          actions={
            <div className="flex flex-wrap gap-2">
              {!made.printRequested && (
                <Button variant="primary" onClick={() => void handlePrintMade()} disabled={printBusy} loading={printBusy}>
                  Print at the bar
                </Button>
              )}
              {/* eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload to reset the form */}
              <Button variant="secondary" onClick={() => window.location.assign('/vouchers/create')}>
                Make another
              </Button>
            </div>
          }
        >
          {made.printRequested
            ? 'Sent to the bar printer. It prints within about a minute, if the till is on.'
            : made.printFailed
              ? 'The voucher was made, but the request to print it could not be saved. Press Print at the bar to try again.'
              : 'It was not sent to the printer. Press Print at the bar to print it.'}
        </Alert>
        {printError && (
          <Alert tone="danger" title="Not sent">
            {printError}
          </Alert>
        )}
      </div>
    )
  }

  return (
    <div data-touch-targets="" className="space-y-6">
      <Card>
        <CardHeader title="Prize" subtitle="What the voucher is for" />
        <CardBody>
          <div role="radiogroup" aria-label="Prize" className="space-y-2">
            {context.types.map((type) => (
              <Radio
                key={type.id}
                name="slip-type"
                value={type.id}
                label={type.displayTitle}
                description={type.printable ? (type.valuePence !== null ? formatPence(type.valuePence) : undefined) : `Not available: ${type.reason}`}
                checked={typeId === type.id}
                disabled={!type.printable}
                onChange={() => setTypeId(type.id)}
              />
            ))}
            {context.types.length === 0 && (
              <p className="text-sm text-text-muted">No voucher types can be made here yet.</p>
            )}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Customer" subtitle="Needed, so the voucher can be found again and the reminders reach them" />
        <CardBody className="space-y-2">
          {customer ? (
            <div className="flex items-center gap-2">
              <Badge tone="primary">{customer.name}</Badge>
              <Button variant="ghost" size="sm" onClick={() => setCustomer(null)}>
                Remove
              </Button>
            </div>
          ) : (
            <>
              <Input
                aria-label="Search customers"
                placeholder="Search by name or mobile"
                value={customerQuery}
                onChange={(event) => setCustomerQuery(event.target.value)}
                autoComplete="off"
              />
              {customerHits.length > 0 && (
                <Card padding="none">
                  <ul className="divide-y divide-border">
                    {customerHits.map((hit) => (
                      <li key={hit.id}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => {
                            setCustomer({ id: hit.id, name: hit.name })
                            setCustomerQuery('')
                            setCustomerHits([])
                          }}
                          className="h-auto w-full justify-between rounded-none px-4 py-2.5 text-left font-normal focus-visible:shadow-ring-inset"
                        >
                          <span className="text-text">{hit.name}</span>
                          <span className="text-sm text-text-muted">{hit.mobile ?? ''}</span>
                        </Button>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}
              {!quickAddOpen && (
                <Button type="button" variant="link" onClick={() => setQuickAddOpen(true)} className="text-sm">
                  Not on File? Add Them
                </Button>
              )}
              {quickAddOpen && (
                <Card variant="secondary" padding="sm">
                  <div className="space-y-2">
                    <p className="text-sm text-text-muted">
                      Adding someone here signs them up for updates from The Anchor, so please say so.
                    </p>
                    <Input
                      aria-label="New customer name"
                      placeholder="First and last name"
                      value={quickAddName}
                      onChange={(event) => setQuickAddName(event.target.value)}
                      autoComplete="off"
                    />
                    <Input
                      aria-label="New customer mobile"
                      placeholder="Mobile number"
                      value={quickAddMobile}
                      onChange={(event) => setQuickAddMobile(event.target.value)}
                      autoComplete="off"
                    />
                    {quickAddError && <p className="text-sm text-danger-fg">{quickAddError}</p>}
                    <FormFooter>
                      <Button variant="ghost" size="sm" onClick={() => setQuickAddOpen(false)}>
                        Cancel
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={quickAddBusy}
                        disabled={quickAddBusy || !quickAddName.trim() || !quickAddMobile.trim()}
                        onClick={() => void handleQuickAdd()}
                      >
                        Add and Attach
                      </Button>
                    </FormFooter>
                  </div>
                </Card>
              )}
            </>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Where it was won" subtitle="One of today's events, or type where" />
        <CardBody className="space-y-3">
          <Fieldset legend="Won at">
            <div className="flex flex-wrap gap-2">
              {context.events.map((event) => (
                <Button
                  key={event.id}
                  type="button"
                  size="sm"
                  variant={eventId === event.id ? 'primary' : 'secondary'}
                  aria-pressed={eventId === event.id}
                  onClick={() => setEventId(eventId === event.id ? null : event.id)}
                >
                  {event.name}
                  {event.time ? ` · ${formatTime12Hour(event.time)}` : ''}
                </Button>
              ))}
              {context.events.length === 0 && (
                <span className="text-sm text-text-muted">No events today. Type where it was won below.</span>
              )}
            </div>
            <Input
              aria-label="Won at (free text)"
              placeholder={selectedEvent ? `Using event: ${selectedEvent.name}` : 'For example: Sunday quiz raffle'}
              value={freeText}
              onChange={(event) => setFreeText(event.target.value)}
              maxLength={200}
            />
          </Fieldset>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Use by" subtitle="How long the customer has to use it" />
        <CardBody className="space-y-3">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Use by">
            {DAY_CHOICES.map((choice) => (
              <Button
                key={choice}
                type="button"
                size="sm"
                variant={days === choice ? 'primary' : 'secondary'}
                aria-pressed={days === choice}
                onClick={() => setDays(choice)}
              >
                {choice} days
              </Button>
            ))}
          </div>
          {useByIso && <p className="text-sm text-text">Use by {formatDateFull(useByIso)}</p>}
          <Checkbox
            label="Print at the bar"
            checked={printAtBar}
            onChange={() => setPrintAtBar((current) => !current)}
          />
          <p className="text-sm text-text-muted">Prints on the bar receipt printer within about a minute, if the till is on.</p>
        </CardBody>
      </Card>

      {errorMessage && (
        <Alert tone="danger" title="Not made">
          {errorMessage}
        </Alert>
      )}

      <FormFooter
        start={
          !ready ? (
            <span className="text-warning-fg">Choose a prize, find the customer and say where it was won.</span>
          ) : undefined
        }
      >
        <Button
          variant="primary"
          size="lg"
          onClick={() => void handleCreate()}
          disabled={!ready || submitting}
          loading={submitting}
        >
          {printAtBar ? 'Create and Print' : 'Create Voucher'}
        </Button>
      </FormFooter>
    </div>
  )
}
