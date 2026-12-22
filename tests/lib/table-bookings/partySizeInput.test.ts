import { describe, expect, it } from 'vitest'
import {
  parseStaffPartySizeInput,
  STAFF_PARTY_SIZE_TYPO_GUARD,
  staffPartySizeInputMax,
} from '@/lib/table-bookings/party-size-input'

// The staff party-size box is a broad typo guard; the server checks the real limit, and only on an
// increase (party-size-change.ts).
describe('staff party size typo guard', () => {
  it('allows up to 50 for an ordinary booking, as Front of House always did', () => {
    expect(staffPartySizeInputMax('regular')).toBe(STAFF_PARTY_SIZE_TYPO_GUARD)
    expect(STAFF_PARTY_SIZE_TYPO_GUARD).toBe(50)
    expect(parseStaffPartySizeInput('25', 'regular')).toEqual({ ok: true, value: 25 })
    expect(parseStaffPartySizeInput('50', null)).toEqual({ ok: true, value: 50 })
    expect(parseStaffPartySizeInput('51', null)).toEqual({ ok: false, message: 'Enter a party size between 1 and 50.' })
  })

  it('lets an ordinary booking of 30 come down to 25', () => {
    expect(parseStaffPartySizeInput('25', 'regular', { currentPartySize: 30 })).toEqual({ ok: true, value: 25 })
  })

  it('never blocks editing a booking already bigger than the guard', () => {
    expect(staffPartySizeInputMax('regular', { currentPartySize: 80 })).toBe(80)
    expect(parseStaffPartySizeInput('75', 'regular', { currentPartySize: 80 })).toEqual({ ok: true, value: 75 })
  })

  it('goes to the staff Christmas limit of 60 for a Christmas booking', () => {
    expect(staffPartySizeInputMax('christmas')).toBe(60)
    expect(parseStaffPartySizeInput('60', 'christmas')).toEqual({ ok: true, value: 60 })
    expect(parseStaffPartySizeInput('61', 'christmas')).toEqual({ ok: false, message: 'Enter a party size between 1 and 60.' })
    expect(parseStaffPartySizeInput('55', 'christmas', { currentPartySize: 70 })).toEqual({ ok: true, value: 55 })
  })

  it('follows a configured limit above the guard when the screen has it', () => {
    expect(staffPartySizeInputMax('regular', { configuredLimit: 120 })).toBe(120)
    expect(parseStaffPartySizeInput('100', 'regular', { configuredLimit: 120 })).toEqual({ ok: true, value: 100 })
  })

  it('still refuses nonsense', () => {
    expect(parseStaffPartySizeInput('0', 'regular').ok).toBe(false)
    expect(parseStaffPartySizeInput('abc', 'regular').ok).toBe(false)
    expect(parseStaffPartySizeInput(2.5, 'regular').ok).toBe(false)
    expect(staffPartySizeInputMax('regular', { currentPartySize: null, configuredLimit: -3 })).toBe(50)
  })
})
