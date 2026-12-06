import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

/**
 * Confirm deposit sends the contract inside the deposit request (owner decision, 5 December 2026), so
 * the contract send is split in two: make the signing requests, then record the send once an email
 * carrying the links has gone. These tests pin the evidence trail: the "link sent" event is written
 * only when an email actually went, to the address that email went to, and a contract that could not
 * be emailed leaves no live request behind. src/lib/signing is unchanged: this uses its existing
 * createSigningRequest / recordSigningLinkSent split.
 */

const mocks = vi.hoisted(() => ({
  recordSigningLinkSent: vi.fn(async () => undefined),
  voidSigningDocument: vi.fn(async () => undefined),
  sendContractEmailToCustomer: vi.fn(async () => undefined),
  markWaiverSent: vi.fn(async () => undefined),
  recheckConfirmation: vi.fn(async () => undefined),
  updates: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/services/private-bookings/confirmation-trigger', () => ({ recheckConfirmation: mocks.recheckConfirmation }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { contact_email: 'host@example.com' }, error: null }) }) }),
      update: (values: Record<string, unknown>) => {
        mocks.updates.push(values)
        return { eq: async () => ({ error: null }) }
      },
      insert: async () => ({ error: null }),
    }),
  })),
}))
vi.mock('@/lib/private-bookings/contract-lifecycle', () => ({
  generateContractDocument: vi.fn(async () => ({
    signingHtml: '<p>contract</p>',
    version: 3,
    booking: { id: 'booking-1', contact_email: 'host@example.com', items: [], waiver_status: null, contract_accepted_at: null },
  })),
  storeContractSnapshot: vi.fn(async () => undefined),
  markWaiverSent: mocks.markWaiverSent,
}))
vi.mock('@/lib/signing/staff', () => ({ getSigningStaffUser: vi.fn(async () => ({ name: 'Pat Manager', position: 'Manager' })) }))
vi.mock('@/lib/signing/service', () => ({
  recordSigningLinkSent: mocks.recordSigningLinkSent,
  voidSigningDocument: mocks.voidSigningDocument,
}))
vi.mock('@/lib/signing/documents/booking-contract', () => ({
  prepareBookingContract: vi.fn(async () => ({
    fullPdf: Buffer.from('full'),
    contract: { pdf: Buffer.from('contract-pdf'), render: {} },
    waiver: { pdf: Buffer.from('food-pdf'), render: {} },
  })),
  createBookingContractSigningRequests: vi.fn(async () => ({
    contract: { documentId: 'doc-contract', partyId: 'party-1', signingUrl: 'https://management.example.com/sign/aaa' },
    waiver: { documentId: 'doc-food', partyId: 'party-2', signingUrl: 'https://management.example.com/sign/bbb' },
  })),
}))
vi.mock('@/lib/email/private-booking-emails', () => ({ sendContractEmailToCustomer: mocks.sendContractEmailToCustomer }))

import { sendPrivateBookingContractForSignature, startPrivateBookingContractSend } from '@/services/private-bookings/contract-send'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.updates.length = 0
})

describe('starting a contract send', () => {
  it('makes the signing requests and sends nothing, records nothing', async () => {
    const pending = await startPrivateBookingContractSend({ bookingId: 'booking-1', userId: 'user-1', via: 'confirm_deposit' })

    expect(pending.links).toEqual({
      contractUrl: 'https://management.example.com/sign/aaa',
      foodAgreementUrl: 'https://management.example.com/sign/bbb',
    })
    expect(pending.attachments.map((file) => file.name)).toEqual([
      'The-Anchor-booking-contract-v3.pdf',
      'The-Anchor-self-catering-agreement-v3.pdf',
    ])
    expect(mocks.sendContractEmailToCustomer).not.toHaveBeenCalled()
    expect(mocks.recordSigningLinkSent).not.toHaveBeenCalled()
    expect(mocks.updates).toEqual([])
  })

  it('records each request as sent, to the address the combined email went to, only when told', async () => {
    const pending = await startPrivateBookingContractSend({ bookingId: 'booking-1', userId: 'user-1' })

    const sent = await pending.complete('alex@example.com')

    expect(mocks.sendContractEmailToCustomer).not.toHaveBeenCalled()
    expect((mocks.recordSigningLinkSent as Mock).mock.calls.map((call) => call[0])).toEqual([
      { documentId: 'doc-contract', partyId: 'party-1', to: 'alex@example.com', userId: 'user-1' },
      { documentId: 'doc-food', partyId: 'party-2', to: 'alex@example.com', userId: 'user-1' },
    ])
    expect(mocks.markWaiverSent).toHaveBeenCalledTimes(1)
    expect(mocks.updates[0]).toMatchObject({ contract_sent_to: 'alex@example.com' })
    expect(mocks.recheckConfirmation).toHaveBeenCalledWith('booking-1', 'contract_sent', { performedByUserId: 'user-1' })
    expect(sent).toMatchObject({ version: 3, sentTo: 'alex@example.com', foodAgreementIncluded: true })
  })

  it('the fallback sends the contract in its own email, then records it to the booking address', async () => {
    const pending = await startPrivateBookingContractSend({ bookingId: 'booking-1', userId: 'user-1' })

    await pending.sendOwnEmail()

    expect(mocks.sendContractEmailToCustomer).toHaveBeenCalledTimes(1)
    expect((mocks.recordSigningLinkSent as Mock).mock.calls.map((call) => call[0].to)).toEqual(['host@example.com', 'host@example.com'])
  })

  it('the fallback withdraws both requests and throws when its email cannot be sent', async () => {
    mocks.sendContractEmailToCustomer.mockRejectedValueOnce(new Error('Resend 500'))
    const pending = await startPrivateBookingContractSend({ bookingId: 'booking-1', userId: 'user-1' })

    await expect(pending.sendOwnEmail()).rejects.toThrow('Resend 500')

    expect(mocks.voidSigningDocument).toHaveBeenCalledTimes(2)
    expect(mocks.recordSigningLinkSent).not.toHaveBeenCalled()
    expect(mocks.updates).toEqual([])
  })

  it('Email Contract on the booking page behaves as before: one email, then recorded', async () => {
    const sent = await sendPrivateBookingContractForSignature({ bookingId: 'booking-1', userId: 'user-1' })

    expect(mocks.sendContractEmailToCustomer).toHaveBeenCalledTimes(1)
    expect(mocks.recordSigningLinkSent).toHaveBeenCalledTimes(2)
    expect(sent).toMatchObject({ version: 3, sentTo: 'host@example.com', signingDocumentId: 'doc-contract', foodAgreementSigningDocumentId: 'doc-food' })
  })
})
