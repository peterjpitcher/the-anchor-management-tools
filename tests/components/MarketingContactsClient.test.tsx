import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => '/marketing/contacts',
}))

vi.mock('@/app/actions/marketing-contacts', () => ({
  getBusinessContactEngagement: vi.fn(),
  resubscribeBusinessContact: vi.fn(),
  unsubscribeBusinessContact: vi.fn(),
  updateBusinessContact: vi.fn(),
}))

import { ContactsClient, type ContactFilters } from '@/app/(authenticated)/marketing/contacts/ContactsClient'
import type { BusinessContactWithClicks } from '@/types/marketing'

const NO_FILTERS: ContactFilters = { search: '', tag: '', cluster: '', eligibility: '', status: '' }

const CONTACT = {
  id: 'c1',
  email: 'jo@acme.test',
  companyName: 'Acme Ltd',
  contactName: 'Jo',
  jobTitle: null,
  tags: ['local'],
  isFreemail: false,
  eligibilityStatus: 'pending_review',
  eligibilityReviewedAt: null,
  marketingStatus: 'subscribed',
  subscriberType: 'unknown',
  clicks: 0,
} as unknown as BusinessContactWithClicks

function element(filters: ContactFilters, page = 1) {
  return (
    <ContactsClient
      initialContacts={[CONTACT]}
      initialTotal={120}
      initialPage={page}
      pageSize={50}
      initialFilters={filters}
      tags={[{ tag: 'local', count: 3 }]}
      clusters={[]}
      pendingReviewCount={0}
      canEdit
      canCreate
      canManageSettings
    />
  )
}

afterEach(() => {
  cleanup()
  push.mockReset()
})

describe('ContactsClient', () => {
  it('labels every filter', () => {
    render(element(NO_FILTERS))
    for (const label of ['Search', 'Tag', 'Area', 'Eligibility', 'Marketing status']) {
      expect(screen.getByLabelText(label)).toBeInTheDocument()
    }
  })

  it('names the create button as the standard does', () => {
    render(element(NO_FILTERS))
    expect(screen.getAllByRole('button', { name: 'New Contact' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Add Contact' })).toBeNull()
  })

  it('follows the URL when the filters change underneath it, and drops the selection', () => {
    const { rerender } = render(element(NO_FILTERS))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select jo@acme.test' }))
    expect(screen.getByText('1 selected on this page')).toBeInTheDocument()

    // Back, forward or the "Review Them" link: new props, same component.
    rerender(element({ ...NO_FILTERS, eligibility: 'pending_review' }))

    expect(screen.getByLabelText('Eligibility')).toHaveValue('pending_review')
    expect(screen.queryByText('1 selected on this page')).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Select jo@acme.test' })).not.toBeChecked()
  })

  it('drops the selection when the page changes', () => {
    const { rerender } = render(element(NO_FILTERS))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select jo@acme.test' }))
    rerender(element(NO_FILTERS, 2))
    expect(screen.queryByText('1 selected on this page')).toBeNull()
  })

  it('puts the row actions in one menu', () => {
    render(element(NO_FILTERS))
    expect(screen.getByRole('button', { name: 'Actions for jo@acme.test' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set Eligibility' })).toBeNull()
  })
})
