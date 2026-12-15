'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, Card, CardBody, CardHeader, Checkbox, FormFooter, Input, Radio, toast } from '@/ds'
import { updateVoucherTypeTillRules } from '@/app/actions/vouchers'
import {
  TILL_PRODUCT_LIST_UNREADABLE,
  offerInWords,
  rulesInWords,
  type OfferInput,
  type VoucherOffer,
  type VoucherTillRules,
} from '@/lib/vouchers/till-rules'
import { ProductPicker, type PickerCategory, type PickerProduct } from './ProductPicker'

interface TillRulesFormProps {
  type: {
    id: string
    displayTitle: string
    rules: VoucherTillRules | null
    /** What it takes off now; missing or null is its value, as printed. */
    offer?: VoucherOffer | null
    /** Whether the card and the email print the rules words now; missing means yes. */
    rulesPrinted?: boolean
  }
  /** The till's product list, or null when it could not be read (the form is then read-only). */
  catalogue: { categories: PickerCategory[]; products: PickerProduct[] } | null
}

type OfferMode = 'value' | 'free' | 'percent'

// Monday first, so Monday to Friday sits together. The numbers are 0 Sunday to 6 Saturday.
const DAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
  { value: 0, label: 'Sunday' },
]

function toggled<T>(values: Set<T>, value: T): Set<T> {
  const next = new Set(values)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

export function TillRulesForm({ type, catalogue }: TillRulesFormProps): React.JSX.Element {
  const router = useRouter()
  const [categoryCodes, setCategoryCodes] = useState<Set<string>>(new Set(type.rules?.categoryCodes ?? []))
  const [productIds, setProductIds] = useState<Set<string>>(new Set(type.rules?.productIds ?? []))
  const [weekdays, setWeekdays] = useState<Set<number>>(new Set(type.rules?.weekdays ?? []))
  const [timeFrom, setTimeFrom] = useState(type.rules?.timeFrom ?? '')
  const [timeTo, setTimeTo] = useState(type.rules?.timeTo ?? '')
  const [offerMode, setOfferMode] = useState<OfferMode>(type.offer?.kind ?? 'value')
  const [freeCount, setFreeCount] = useState(type.offer?.kind === 'free' ? String(type.offer.maxItems ?? 1) : '1')
  const [percent, setPercent] = useState(type.offer?.kind === 'percent' ? String(type.offer.percent ?? '') : '')
  const [percentMax, setPercentMax] = useState(
    type.offer?.kind === 'percent' && type.offer.maxItems !== null ? String(type.offer.maxItems) : ''
  )
  const [mixerOn, setMixerOn] = useState(type.offer?.extra != null)
  const [mixerCategories, setMixerCategories] = useState<Set<string>>(new Set(type.offer?.extra?.withCategoryCodes ?? []))
  const [mixerProducts, setMixerProducts] = useState<Set<string>>(new Set(type.offer?.extra?.productIds ?? []))
  const [rulesPrinted, setRulesPrinted] = useState(type.rulesPrinted ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const unavailable = catalogue === null

  const names = useMemo(() => {
    const products: Record<string, string> = {}
    const categories: Record<string, string> = {}
    for (const product of catalogue?.products ?? []) products[product.id] = product.name
    for (const category of catalogue?.categories ?? []) categories[category.code] = category.name
    return { products, categories }
  }, [catalogue])

  const bothTimesOrNeither = (timeFrom === '') === (timeTo === '')

  const draft = {
    productIds: [...productIds],
    categoryCodes: [...categoryCodes],
    weekdays: [...weekdays].sort((a, b) => a - b),
    timeFrom: timeFrom === '' ? null : timeFrom,
    timeTo: timeTo === '' ? null : timeTo,
  }
  const preview = bothTimesOrNeither ? rulesInWords(draft, names) : null

  // The offer as the server wants it, or the reason it cannot be sent yet.
  function buildOffer(): { offer: OfferInput | null } | { problem: string } {
    if (offerMode === 'value') return { offer: null }
    if (offerMode === 'free') {
      const count = Number(freeCount)
      if (freeCount.trim() === '' || !Number.isInteger(count) || count < 1 || count > 50) {
        return { problem: 'Say how many items are free: a whole number from 1 to 50.' }
      }
      if (!mixerOn) return { offer: { kind: 'free', percent: null, maxItems: count, extra: null } }
      if (mixerCategories.size === 0 || mixerProducts.size === 0) {
        return { problem: 'For a free mixer, choose the categories it goes with and the mixer products, or switch it off.' }
      }
      return {
        offer: {
          kind: 'free',
          percent: null,
          maxItems: count,
          extra: { withCategoryCodes: [...mixerCategories], productIds: [...mixerProducts] },
        },
      }
    }
    const pct = Number(percent)
    if (percent.trim() === '' || !Number.isInteger(pct) || pct < 1 || pct > 100) {
      return { problem: 'Give the percentage: a whole number from 1 to 100.' }
    }
    const most = Number(percentMax)
    if (percentMax.trim() !== '' && (!Number.isInteger(most) || most < 1 || most > 50)) {
      return { problem: 'The most items must be a whole number from 1 to 50, or empty for no limit.' }
    }
    return { offer: { kind: 'percent', percent: pct, maxItems: percentMax.trim() === '' ? null : most, extra: null } }
  }
  const builtOffer = buildOffer()
  const offerPreview = 'offer' in builtOffer ? offerInWords(builtOffer.offer) : null

  async function save(): Promise<void> {
    setError(null)
    if (unavailable) return
    if (!bothTimesOrNeither) {
      setError('Give both ends of the time window, or neither.')
      return
    }
    if ('problem' in builtOffer) {
      setError(builtOffer.problem)
      return
    }
    setSaving(true)
    try {
      const result = await updateVoucherTypeTillRules({
        typeId: type.id,
        rules: draft,
        offer: builtOffer.offer,
        rulesPrinted,
      })
      if (result.error) {
        setError(result.error)
        return
      }
      toast.success('Rules saved')
      router.push('/vouchers/types')
      router.refresh()
    } catch {
      setError('Could not save the rules. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      {unavailable && (
        <Alert tone="danger" title="Rules cannot be changed now">
          {TILL_PRODUCT_LIST_UNREADABLE}
        </Alert>
      )}

      <Card>
        <CardHeader
          title={type.displayTitle}
          subtitle="Leave everything empty for no till rules: only the printed terms apply."
        />
        <CardBody>
          <p className="text-sm text-text-muted">
            The till enforces these when the voucher is taken off a bill, and the card and the email print them in words.
            Rules apply to vouchers already printed.
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Categories" subtitle="The voucher can come off anything in these categories." />
        <CardBody>
          {unavailable ? (
            <p className="text-sm text-text-muted">Not available.</p>
          ) : (
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
              {catalogue.categories.map((category) => (
                <Checkbox
                  key={category.code}
                  label={category.name}
                  checked={categoryCodes.has(category.code)}
                  onChange={() => setCategoryCodes((current) => toggled(current, category.code))}
                />
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Products" subtitle="Or on these products." />
        <CardBody>
          {unavailable ? (
            <p className="text-sm text-text-muted">Not available.</p>
          ) : (
            <ProductPicker
              catalogue={catalogue}
              selected={productIds}
              onToggle={(id) => setProductIds((current) => toggled(current, id))}
            />
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="What it takes off" subtitle="What the till does with the voucher when it is used on a bill." />
        <CardBody>
          <div role="radiogroup" aria-label="What it takes off" className="space-y-2">
            <Radio
              name="offer-mode"
              value="value"
              label="Its value, as printed"
              description="The voucher takes its printed amount (or percentage) off the bill."
              checked={offerMode === 'value'}
              onChange={() => setOfferMode('value')}
              disabled={unavailable}
            />
            <Radio
              name="offer-mode"
              value="free"
              label="Free items"
              description="Whole items come free, whatever they cost, up to a number."
              checked={offerMode === 'free'}
              onChange={() => setOfferMode('free')}
              disabled={unavailable}
            />
            <Radio
              name="offer-mode"
              value="percent"
              label="A percentage"
              description="A percentage comes off the items it covers."
              checked={offerMode === 'percent'}
              onChange={() => setOfferMode('percent')}
              disabled={unavailable}
            />
          </div>

          {offerMode === 'free' && (
            <div className="mt-4 space-y-4">
              <Input
                type="number"
                label="How many items are free"
                value={freeCount}
                onChange={(event) => setFreeCount(event.target.value)}
                min={1}
                max={50}
              />
              <Checkbox
                label="A mixer comes free too"
                checked={mixerOn}
                onChange={() => setMixerOn((current) => !current)}
                disabled={unavailable}
              />
              {mixerOn && catalogue && (
                <div className="space-y-4 border-l-2 border-border pl-4">
                  <div role="group" aria-label="Mixer goes with these categories">
                    <p className="mb-1 text-sm font-medium text-text">The mixer goes with these categories</p>
                    <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                      {catalogue.categories.map((category) => (
                        <Checkbox
                          key={category.code}
                          label={category.name}
                          checked={mixerCategories.has(category.code)}
                          onChange={() => setMixerCategories((current) => toggled(current, category.code))}
                        />
                      ))}
                    </div>
                  </div>
                  <div role="group" aria-label="Mixer products">
                    <p className="mb-1 text-sm font-medium text-text">The mixer products</p>
                    <ProductPicker
                      catalogue={catalogue}
                      selected={mixerProducts}
                      onToggle={(id) => setMixerProducts((current) => toggled(current, id))}
                      searchLabel="Search mixers"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {offerMode === 'percent' && (
            <div className="mt-4 grid grid-cols-2 gap-4">
              <Input
                type="number"
                label="Percentage off"
                value={percent}
                onChange={(event) => setPercent(event.target.value)}
                min={1}
                max={100}
              />
              <Input
                type="number"
                label="The most items"
                value={percentMax}
                onChange={(event) => setPercentMax(event.target.value)}
                hint="Leave empty for no limit."
                min={1}
                max={50}
              />
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Days and times" subtitle="Leave empty for any day and any time." />
        <CardBody>
          <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
            {DAYS.map((day) => (
              <Checkbox
                key={day.value}
                label={day.label}
                checked={weekdays.has(day.value)}
                onChange={() => setWeekdays((current) => toggled(current, day.value))}
              />
            ))}
          </div>
          <div className="mt-4 grid grid-cols-2 gap-4">
            <Input
              type="time"
              label="From"
              value={timeFrom}
              onChange={(event) => setTimeFrom(event.target.value)}
              error={!bothTimesOrNeither && timeFrom === '' ? 'Give both ends, or neither' : undefined}
            />
            <Input
              type="time"
              label="To"
              value={timeTo}
              onChange={(event) => setTimeTo(event.target.value)}
              hint="A window that ends before it starts runs past midnight."
              error={!bothTimesOrNeither && timeTo === '' ? 'Give both ends, or neither' : undefined}
            />
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="How it will read" />
        <CardBody>
          <p className="text-sm text-text" data-testid="rules-preview">
            {preview ?? 'No till rules. Only the printed terms apply.'}
          </p>
          <p className="mt-2 text-sm text-text" data-testid="offer-preview">
            {offerPreview ?? 'It takes off its value, as printed.'}
          </p>
          <div className="mt-3">
            <Checkbox
              label="Print these rules on the card and in the email"
              checked={rulesPrinted}
              onChange={() => setRulesPrinted((current) => !current)}
              disabled={unavailable}
            />
          </div>
        </CardBody>
      </Card>

      {error && (
        <Alert tone="danger" title="Could not save the rules">
          {error}
        </Alert>
      )}

      <FormFooter>
        <Button variant="secondary" onClick={() => router.push('/vouchers/types')} disabled={saving}>
          Cancel
        </Button>
        <Button onClick={() => void save()} disabled={unavailable || saving} loading={saving}>
          Save rules
        </Button>
      </FormFooter>
    </div>
  )
}
