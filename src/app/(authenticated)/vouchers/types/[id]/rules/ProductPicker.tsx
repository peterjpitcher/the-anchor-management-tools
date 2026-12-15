'use client'

import { useMemo, useState } from 'react'
import { Checkbox, Input } from '@/ds'

export interface PickerCategory {
  code: string
  name: string
}

export interface PickerProduct {
  id: string
  name: string
  category_code: string | null
  is_present: boolean
}

interface ProductPickerProps {
  catalogue: { categories: PickerCategory[]; products: PickerProduct[] }
  selected: Set<string>
  onToggle: (productId: string) => void
  /** The search box's label. Each picker on a page needs its own, so a label points at one box. */
  searchLabel?: string
}

const OTHER_GROUP = '__other__'

/**
 * The till's products, grouped by category, with a search box. A product the till no longer sells
 * is shown only while it is still chosen. Used for the products a voucher covers and for the
 * mixer that comes free with a free item.
 */
export function ProductPicker({
  catalogue,
  selected,
  onToggle,
  searchLabel = 'Search products',
}: ProductPickerProps): React.JSX.Element {
  const [search, setSearch] = useState('')

  const groups = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const categoryNames = new Set(catalogue.categories.map((category) => category.code))
    const byGroup = new Map<string, PickerProduct[]>()
    for (const product of catalogue.products) {
      if (!product.is_present && !selected.has(product.id)) continue
      if (needle && !product.name.toLowerCase().includes(needle)) continue
      const key = product.category_code && categoryNames.has(product.category_code) ? product.category_code : OTHER_GROUP
      byGroup.set(key, [...(byGroup.get(key) ?? []), product])
    }
    const ordered = catalogue.categories
      .filter((category) => byGroup.has(category.code))
      .map((category) => ({ key: category.code, title: category.name, products: byGroup.get(category.code) ?? [] }))
    if (byGroup.has(OTHER_GROUP)) {
      ordered.push({ key: OTHER_GROUP, title: 'Other', products: byGroup.get(OTHER_GROUP) ?? [] })
    }
    return ordered
  }, [catalogue, search, selected])

  return (
    <div className="space-y-4">
      <Input
        label={searchLabel}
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
                  checked={selected.has(product.id)}
                  onChange={() => onToggle(product.id)}
                />
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  )
}
