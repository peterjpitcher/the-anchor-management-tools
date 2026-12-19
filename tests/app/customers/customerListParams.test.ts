import { describe, expect, it } from 'vitest'
import {
  buildCustomersListHref,
  parseCustomersListParams,
} from '@/app/(authenticated)/customers/_shared/list-url'
import { buildCustomerFormData } from '@/app/(authenticated)/customers/_shared/customer-form-data'

describe('customer list params', () => {
  it('clamps size to 10..100 and page to 1 or more', () => {
    expect(parseCustomersListParams({ size: '100000', page: '-3' })).toMatchObject({ pageSize: 100, page: 1 })
    expect(parseCustomersListParams({ size: '2', page: '0' })).toMatchObject({ pageSize: 10, page: 1 })
    expect(parseCustomersListParams({ size: 'abc', page: 'abc' })).toMatchObject({ pageSize: 50, page: 1 })
    expect(parseCustomersListParams({ size: '25', page: '4.7' })).toMatchObject({ pageSize: 25, page: 4 })
  })

  it('still reads the legacy ?deactivated=1 link', () => {
    expect(parseCustomersListParams({ deactivated: '1' }).smsFilter).toBe('deactivated')
    expect(parseCustomersListParams({ sms: 'active', deactivated: '1' }).smsFilter).toBe('active')
  })

  it('round-trips a state through the URL and leaves defaults out', () => {
    expect(buildCustomersListHref({ page: 1, pageSize: 50, search: '', smsFilter: 'all' })).toBe('/customers')
    const href = buildCustomersListHref({ page: 3, pageSize: 25, search: 'o\'neil & co', smsFilter: 'active' })
    const params = Object.fromEntries(new URL(href, 'http://x').searchParams)
    expect(parseCustomersListParams(params)).toEqual({ page: 3, pageSize: 25, search: 'o\'neil & co', smsFilter: 'active' })
  })
})

describe('customer form data', () => {
  it('sends every field even when blank, so a cleared email or last name is saved', () => {
    const formData = buildCustomerFormData({ first_name: 'Jane', last_name: null, email: null, mobile_number: '+447700900123' })
    expect(formData.get('email')).toBe('')
    expect(formData.get('last_name')).toBe('')
    expect(formData.get('mobile_number')).toBe('+447700900123')
    expect(formData.get('default_country_code')).toBe('44')
  })
})
