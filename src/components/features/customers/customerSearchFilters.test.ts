import { describe, expect, it } from 'vitest'
import { buildCustomerListSearchFilter, buildCustomerSearchFilter } from './customerSearchFilters'

describe('buildCustomerSearchFilter', () => {
  it('searches local UK phone numbers in raw and E.164 columns', () => {
    const filter = buildCustomerSearchFilter('07700 900123')

    expect(filter).toContain('mobile_number.ilike.')
    expect(filter).toContain('mobile_e164.ilike.')
    expect(filter).toContain('+447700900123')
  })

  it('keeps a multi-part surname together', () => {
    const filter = buildCustomerSearchFilter('Adam Lloyd Jones')

    expect(filter).toContain('first_name.ilike."%adam%"')
    expect(filter).toContain('last_name.ilike."%lloyd jones%"')
  })

  it('quotes PostgREST filter values', () => {
    const filter = buildCustomerSearchFilter('O"Brien')

    expect(filter).toContain('\\"')
  })
})

describe('buildCustomerListSearchFilter', () => {
  it('finds a full name typed in either order', () => {
    const filter = buildCustomerListSearchFilter('John Smith')

    expect(filter).toContain('and(first_name.ilike."%John%",last_name.ilike."%Smith%")')
    expect(filter).toContain('and(first_name.ilike."%Smith%",last_name.ilike."%John%")')
  })

  it('still matches the whole term against name, email and phone', () => {
    const filter = buildCustomerListSearchFilter('john@example.com')

    expect(filter).toContain('first_name.ilike."%john@example.com%"')
    expect(filter).toContain('email.ilike."%john@example.com%"')
    expect(filter).toContain('mobile_number.ilike."%john@example.com%"')
    expect(filter).not.toContain('and(')
  })

  it('adds phone variants for a number typed the local way', () => {
    const filter = buildCustomerListSearchFilter('07700 900123')

    expect(filter).toContain('mobile_number.ilike."%+447700900123%"')
  })

  it('quotes the term so commas and brackets cannot break the filter', () => {
    const filter = buildCustomerListSearchFilter('Smith, (x)')

    expect(filter).toContain('first_name.ilike."%Smith, (x)%"')
  })

  it('returns nothing for a blank term', () => {
    expect(buildCustomerListSearchFilter('   ')).toBe('')
  })
})
