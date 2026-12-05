'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Alert, Button, Card, CardBody, CardHeader, Checkbox, FormFooter, Input, toast } from '@/ds'
import { updateVoucherTypeTillRules } from '@/app/actions/vouchers'
import {
  TILL_PRODUCT_LIST_UNREADABLE,
  rulesInWords,
  type VoucherTillRules,
} from '@/lib/vouchers/till-rules'

interface CatalogueCategory {
  code: string
  name: string
}

interface CatalogueProduct {
  id: string
  name: string
  category_code: string | null
  is_present: boolean
}

interface TillRulesFormProps {
  type: { id: string; displayTitle: string; rules: VoucherTillRules | null }
  /** The till's product list, or null when it could not be read (the form is then read-only). */
  catalogue: { categories: CatalogueCategory[]; products: CatalogueProduct[] } | null
}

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

const OTHER_GROUP = '__other__'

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
  const [search, setSearch] = useState('')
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

  const groups = useMemo(() => {
    if (!catalogue) return []
    const needle = search.trim().toLowerCase()
    const byGroup = new Map<string, CatalogueProduct[]>()
    for (const product of catalogue.products) {
      // A product the till no longer sells is shown only while it is still chosen.
      if (!product.is_present && !productIds.has(product.id)) continue
      if (needle && !product.name.toLowerCase().includes(needle)) continue
      const key = product.category_code && names.categories[product.category_code] ? product.category_code : OTHER_GROUP
      byGroup.set(key, [...(byGroup.get(key) ?? []), product])
    }
    const ordered = catalogue.categories
      .filter((category) => byGroup.has(category.code))
      .map((category) => ({ key: category.code, title: category.name, products: byGroup.get(category.code) ?? [] }))
    if (byGroup.has(OTHER_GROUP)) {
      ordered.push({ key: OTHER_GROUP, title: 'Other', products: byGroup.get(OTHER_GROUP) ?? [] })
    }
    return ordered
  }, [catalogue, search, productIds, names])

  const bothTimesOrNeither = (timeFrom === '') === (timeTo === '')

  const draft = {
    productIds: [...productIds],
    categoryCodes: [...categoryCodes],
    weekdays: [...weekdays].sort((a, b) => a - b),
    timeFrom: timeFrom === '' ? null : timeFrom,
    timeTo: timeTo === '' ? null : timeTo,
  }
  const preview = bothTimesOrNeither ? rulesInWords(draft, names) : null

  async function save(): Promise<void> {
    setError(null)
    if (unavailable) return
    if (!bothTimesOrNeither) {
      setError('Give both ends of the time window, or neither.')
      return
    }
    setSaving(true)
    try {
      const result = await updateVoucherTypeTillRules({ typeId: type.id, rules: draft })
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
            <div className="space-y-4">
              <Input
                label="Search products"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Start typing a product name"
              />
              {groups.length === 0 ? (
                <p className="text-sm text-text-muted">No products match.</p>
              ) : (
                groups.map((group) => (
                  <div key={group.key}>
                    <p className="mb-1 text-sm font-medium text-text">{group.title}</p>
                    <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                      {group.products.map((product) => (
                        <Checkbox
                          key={product.id}
                          label={product.is_present ? product.name : `${product.name} (no longer sold)`}
                          className={product.is_present ? undefined : 'line-through'}
                          checked={productIds.has(product.id)}
                          onChange={() => setProductIds((current) => toggled(current, product.id))}
                        />
                      ))}
                    </div>
                  </div>
                ))
              )}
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
