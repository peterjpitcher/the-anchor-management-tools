import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const push = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/mgd',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/actions/mgd', () => ({
  getCollections: vi.fn(),
  getReturns: vi.fn(),
  getCurrentReturn: vi.fn(),
  deleteCollection: vi.fn(),
  updateReturnStatus: vi.fn(),
  updateReturnMachineCount: vi.fn(),
  createCollection: vi.fn(),
  updateCollection: vi.fn(),
}))

import { MgdClient } from '@/app/(authenticated)/mgd/_components/MgdClient'
import type { MgdCollection, MgdReturn } from '@/app/actions/mgd'

const openReturn: MgdReturn = {
  id: 'return-1',
  period_start: '2026-11-01',
  period_end: '2027-01-31',
  total_net_take: 0.09,
  // Three £0.03 collections, each rounded to £0.01 duty on its own.
  total_mgd: 0.03,
  total_vat_on_supplier: 0,
  status: 'open',
  submitted_at: null,
  submitted_by: null,
  date_paid: null,
  machine_count: 1,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  collection_count: 1,
}

const collection: MgdCollection = {
  id: 'c-1',
  collection_date: '2026-12-01',
  net_take: 0.09,
  mgd_amount: 0.02,
  vat_on_supplier: 0,
  notes: null,
  created_by: null,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
}

afterEach(() => cleanup())

describe('MgdClient permissions', () => {
  it('shows view-only users the figures without any control that changes them', () => {
    render(<MgdClient initialReturn={openReturn} initialCollections={[collection]} initialReturns={[openReturn]} />)

    expect(screen.queryByRole('button', { name: 'Record Collection' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark as Submitted' })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
    // Reading the HMRC boxes is still allowed.
    expect(screen.getByRole('button', { name: 'HMRC Format' })).toBeInTheDocument()
  })

  it('gives managers the controls', () => {
    render(<MgdClient initialReturn={openReturn} initialCollections={[collection]} initialReturns={[openReturn]} canManage />)

    expect(screen.getAllByRole('button', { name: 'Record Collection' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Mark as Submitted' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument()
  })

  it('shows the duty due as 20% of the period total, matching the HMRC boxes', () => {
    render(<MgdClient initialReturn={openReturn} initialCollections={[collection]} initialReturns={[openReturn]} />)

    // £0.02, not the £0.03 sum of per-collection rounding.
    expect(screen.getByText('MGD Due (20%)').parentElement).toHaveTextContent('£0.02')
    fireEvent.click(screen.getByRole('button', { name: 'HMRC Format' }))
    expect(screen.getByText('MGD due at standard rate:').parentElement).toHaveTextContent('£0.02')
    expect(screen.queryByText(/5%/)).not.toBeInTheDocument()
  })
})
