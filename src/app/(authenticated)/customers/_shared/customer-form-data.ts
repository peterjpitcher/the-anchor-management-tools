import type { Customer } from '@/types/database'

/** What CustomerForm hands back: the editable customer fields. */
export type CustomerFormValues = Pick<Customer, 'first_name' | 'last_name' | 'email' | 'mobile_number'>

/**
 * The FormData createCustomer and updateCustomer read, built the same way on every screen that
 * saves a customer. Pure module, safe to import from server and client components.
 *
 * Every field is sent, even when blank. updateCustomer treats an absent email key as "not
 * edited", so leaving a cleared email out kept the old address while the screen said it was
 * saved. A blank last name and mobile number are sent for the same reason: the server, not the
 * form, decides what a blank value means.
 */
export function buildCustomerFormData(values: CustomerFormValues): FormData {
  const formData = new FormData()
  formData.append('first_name', values.first_name ?? '')
  formData.append('last_name', values.last_name ?? '')
  formData.append('mobile_number', values.mobile_number ?? '')
  formData.append('email', values.email ?? '')
  formData.append('default_country_code', '44')
  return formData
}
