import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

/**
 * updateCustomer, updateCustomerNotes and importCustomers: what a blank field means, what a
 * partial save reports, and what is refused before the service runs.
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('@/app/actions/rbac', () => ({ checkUserPermission: vi.fn() }))
vi.mock('@/app/actions/audit', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/services/customers', () => ({
  CustomerService: { updateCustomer: vi.fn(), importCustomers: vi.fn() },
}))
vi.mock('@/services/consent', () => ({ ConsentService: { toggleSmsServiceOptIn: vi.fn() } }))
vi.mock('@/services/private-bookings/contact-sync', () => ({
  copyCustomerContactToBookings: vi.fn(),
  findUpcomingBookingsWithOldContact: vi.fn(async () => []),
}))

import { checkUserPermission } from '@/app/actions/rbac'
import { logAuditEvent } from '@/app/actions/audit'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { CustomerService } from '@/services/customers'
import { ConsentService } from '@/services/consent'
import { importCustomers, updateCustomer, updateCustomerNotes } from '@/app/actions/customers'

const mockedPermission = checkUserPermission as unknown as Mock
const mockedAudit = logAuditEvent as unknown as Mock
const mockedCreateClient = createClient as unknown as Mock
const mockedCreateAdminClient = createAdminClient as unknown as Mock
const mockedUpdate = CustomerService.updateCustomer as unknown as Mock
const mockedImport = CustomerService.importCustomers as unknown as Mock
const mockedToggleSms = ConsentService.toggleSmsServiceOptIn as unknown as Mock

const CUSTOMER_ID = '0b6f6a52-3c55-4f4e-9b9e-1f2a3b4c5d6e'

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

type NotesState = {
  before: { internal_notes: string | null } | null
  updated: { id: string } | null
  updatedWith: Record<string, unknown> | null
}

function sessionClient(notes: NotesState) {
  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'manager@example.com' } }, error: null }) },
    from: vi.fn(() => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: notes.before, error: null }) }) }),
      update: (payload: Record<string, unknown>) => {
        notes.updatedWith = payload
        return { eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: notes.updated, error: null }) }) }) }
      },
    })),
  }
}

let notesState: NotesState

beforeEach(() => {
  vi.clearAllMocks()
  mockedPermission.mockResolvedValue(true)
  notesState = { before: { internal_notes: 'old private note' }, updated: { id: CUSTOMER_ID }, updatedWith: null }
  mockedCreateClient.mockResolvedValue(sessionClient(notesState))
  mockedCreateAdminClient.mockReturnValue({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
  })
  mockedUpdate.mockImplementation(async (id: string, input: Record<string, unknown>) => ({ id, ...input }))
})

describe('updateCustomer', () => {
  it('clears a submitted blank last name and leaves an unsubmitted field alone', async () => {
    const result = await updateCustomer(CUSTOMER_ID, form({ first_name: 'Ann', last_name: '', mobile_number: '07700900123' }))

    expect(result.error).toBeUndefined()
    const input = mockedUpdate.mock.calls[0][1]
    expect(input.last_name).toBe('')
    expect(input.first_name).toBe('Ann')
    expect(input.email).toBeUndefined()
  })

  it('refuses to clear the mobile number instead of silently keeping the old one', async () => {
    const result = await updateCustomer(CUSTOMER_ID, form({ first_name: 'Ann', mobile_number: '   ' }))

    expect(result.error).toBe('A mobile number is required. It can be changed but not removed.')
    expect(mockedUpdate).not.toHaveBeenCalled()
  })

  it('validates the number against the submitted country code', async () => {
    const irish = await updateCustomer(
      CUSTOMER_ID,
      form({ first_name: 'Ann', mobile_number: '087 123 4567', default_country_code: '353' }),
    )

    expect(irish.error).toBeUndefined()
    expect(mockedUpdate.mock.calls[0][1]).toEqual(expect.objectContaining({ default_country_code: '353' }))
  })

  it('reports a saved record whose SMS preference failed, not a generic failure', async () => {
    mockedToggleSms.mockRejectedValue(new Error('consent write failed'))

    const result = await updateCustomer(
      CUSTOMER_ID,
      form({ first_name: 'Ann', mobile_number: '07700900123', sms_opt_in: 'on' }),
    )

    expect(mockedUpdate).toHaveBeenCalled()
    expect(result).toEqual(expect.objectContaining({
      error: 'Saved, but the SMS preference failed to update. Try changing it again.',
      saved: true,
    }))
  })
})

describe('updateCustomerNotes', () => {
  it('saves, and audits presence and length but never the text', async () => {
    const result = await updateCustomerNotes(CUSTOMER_ID, '  new note  ')

    expect(result).toEqual({ success: true })
    expect(notesState.updatedWith).toEqual({ internal_notes: 'new note' })
    const audit = mockedAudit.mock.calls[0][0]
    expect(audit.old_values).toEqual({ has_internal_notes: true, internal_notes_length: 16 })
    expect(audit.new_values).toEqual({ has_internal_notes: true, internal_notes_length: 8 })
    expect(JSON.stringify(audit)).not.toContain('private note')
  })

  it('says so when no row was updated', async () => {
    notesState.updated = null

    const result = await updateCustomerNotes(CUSTOMER_ID, 'note')

    expect(result).toEqual({ error: 'Customer not found' })
    expect(mockedAudit).not.toHaveBeenCalled()
  })

  it('refuses over-long notes and a bad id before writing', async () => {
    expect(await updateCustomerNotes(CUSTOMER_ID, 'x'.repeat(5001))).toEqual({
      error: 'Notes must be 5,000 characters or fewer',
    })
    expect(await updateCustomerNotes('not-a-uuid', 'note')).toEqual({ error: 'Customer not found' })
    expect(notesState.updatedWith).toBeNull()
  })
})

describe('importCustomers', () => {
  it('refuses a file over the row cap before the service runs', async () => {
    const rows = Array.from({ length: 2001 }, (_unused, index) => ({
      first_name: `Guest${index}`,
      mobile_number: '07700900123',
    }))

    const result = await importCustomers(rows)

    expect(result.error).toContain('at most 2,000')
    expect(mockedImport).not.toHaveBeenCalled()
  })

  it('counts rows that fail validation as invalid and imports the rest', async () => {
    mockedImport.mockResolvedValue({ created: [{ id: 'c1' }], skippedInvalid: 0, skippedDuplicates: 0, skippedExisting: 0 })

    const result = await importCustomers([
      { first_name: 'Ann', mobile_number: '07700900123', email: '' },
      { first_name: 'Bad', mobile_number: '07700900124', email: 'not-an-email' },
      { first_name: 'x'.repeat(101), mobile_number: '07700900125' },
    ])

    expect(mockedImport).toHaveBeenCalledTimes(1)
    expect(mockedImport.mock.calls[0][0]).toEqual([
      expect.objectContaining({ first_name: 'Ann', mobile_number: '07700900123', email: undefined }),
    ])
    expect(result).toEqual(expect.objectContaining({ success: true, created: 1, skippedInvalid: 2 }))
  })
})
