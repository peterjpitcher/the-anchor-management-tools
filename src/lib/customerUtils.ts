import type { Customer } from '@/types/database'

export type CustomerWithLoyalty = Customer & {
  isLoyal?: boolean
}
