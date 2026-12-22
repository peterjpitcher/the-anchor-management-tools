import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The customer picker is an ARIA combobox: arrow keys, Enter and Escape work, a slow reply to an
 * earlier search cannot overwrite a later one, placeholder customers never show, and the initial
 * load reads only the columns it shows.
 */

type Row = { id: string; first_name: string; last_name: string | null; mobile_number: string | null; email: string | null }

const state = vi.hoisted(() => ({
  calls: [] as Array<{ select: string; eqs: Array<[string, unknown]>; or?: string }>,
  // Each search call takes the next pending reply, resolved by the test.
  replies: [] as Array<(rows: Row[]) => void>,
  singleRow: null as Row | null,
}))

function builder() {
  const call = { select: '', eqs: [] as Array<[string, unknown]>, or: undefined as string | undefined }
  state.calls.push(call)
  const chain: Record<string, unknown> = {
    select(columns: string) { call.select = columns; return chain },
    eq(column: string, value: unknown) { call.eqs.push([column, value]); return chain },
    or(filter: string) { call.or = filter; return chain },
    order() { return chain },
    limit() {
      return new Promise((resolve) => {
        state.replies.push((rows) => resolve({ data: rows, error: null }))
      })
    },
    single() { return Promise.resolve({ data: state.singleRow, error: null }) },
  }
  return chain
}

const supabaseClient = vi.hoisted(() => ({ from: () => ({}) }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => supabaseClient }))

import CustomerSearchInput from '@/components/features/customers/CustomerSearchInput'

const JO: Row = { id: 'c1', first_name: 'Jo', last_name: 'Bloggs', mobile_number: '07700900101', email: null }
const JOHN: Row = { id: 'c2', first_name: 'John', last_name: 'Smith', mobile_number: '07700900102', email: null }

beforeEach(() => {
  vi.useFakeTimers()
  state.calls = []
  state.replies = []
  state.singleRow = null
  supabaseClient.from = () => builder() as never
})

afterEach(() => {
  vi.useRealTimers()
})

async function type(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } })
  await act(async () => { vi.advanceTimersByTime(350) })
}

async function reply(index: number, rows: Row[]) {
  await act(async () => { state.replies[index](rows) })
}

describe('CustomerSearchInput combobox', () => {
  it('filters out placeholder customers in the query', async () => {
    render(<CustomerSearchInput onCustomerSelect={vi.fn()} />)
    await type(screen.getByRole('combobox'), 'jo')
    expect(state.calls[0].eqs).toContainEqual(['is_placeholder', false])
    expect(state.calls[0].select).toBe('id, first_name, last_name, mobile_number, email')
  })

  it('moves through results with the arrow keys and picks one with Enter', async () => {
    const onSelect = vi.fn()
    render(<CustomerSearchInput onCustomerSelect={onSelect} />)
    const input = screen.getByRole('combobox')
    await type(input, 'jo')
    await reply(0, [JO, JOHN])

    expect(input).toHaveAttribute('aria-expanded', 'true')
    const listbox = screen.getByRole('listbox')
    expect(input).toHaveAttribute('aria-controls', listbox.id)
    expect(screen.getAllByRole('option')).toHaveLength(2)

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const options = screen.getAllByRole('option')
    expect(input).toHaveAttribute('aria-activedescendant', options[1].id)
    expect(options[1]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith(JOHN)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(input).toHaveValue('John Smith')
  })

  it('closes the list with Escape without picking anything', async () => {
    const onSelect = vi.fn()
    render(<CustomerSearchInput onCustomerSelect={onSelect} />)
    const input = screen.getByRole('combobox')
    await type(input, 'jo')
    await reply(0, [JO])
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(input).toHaveAttribute('aria-expanded', 'false')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('drops a slow reply to an earlier search', async () => {
    render(<CustomerSearchInput onCustomerSelect={vi.fn()} />)
    const input = screen.getByRole('combobox')
    await type(input, 'jo')
    await type(input, 'john')
    await reply(1, [JOHN])
    await reply(0, [JO, JOHN])
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]).toHaveTextContent('John Smith')
  })

  it('does not search after it unmounts', async () => {
    const { unmount } = render(<CustomerSearchInput onCustomerSelect={vi.fn()} />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'jo' } })
    unmount()
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(state.calls).toHaveLength(0)
  })

  it('loads a selected customer with only the columns it shows', async () => {
    state.singleRow = JO
    render(<CustomerSearchInput onCustomerSelect={vi.fn()} selectedCustomerId="c1" />)
    await act(async () => {})
    expect(state.calls[0].select).toBe('id, first_name, last_name, mobile_number, email')
    expect(screen.getByRole('combobox')).toHaveValue('Jo Bloggs')
  })
})
