import type { Customer } from '@/types/database'

interface CustomerNameProps {
  /** Only the name and mobile are read, so any customer-shaped row will do. */
  customer: Pick<Customer, 'first_name' | 'last_name' | 'mobile_number'>
  showMobile?: boolean
  className?: string
}

export function CustomerName({ customer, showMobile = false, className = '' }: CustomerNameProps) {
  const fullName = [customer.first_name, customer.last_name ?? ''].filter(Boolean).join(' ')
  return (
    <span className={className}>
      {fullName || customer.first_name}
      {showMobile && customer.mobile_number ? ` (${customer.mobile_number})` : ''}
    </span>
  )
}
