import type { CustomerSmsFilter } from '@/app/actions/customers'

/**
 * The customer list's URL state. Pure module, safe to import from server and client components.
 * The list page reads these params and the list writes them, so both sides share one parser.
 */

export const CUSTOMERS_LIST_PATH = '/customers'
export const DEFAULT_CUSTOMERS_PAGE_SIZE = 50
export const MIN_CUSTOMERS_PAGE_SIZE = 10
export const MAX_CUSTOMERS_PAGE_SIZE = 100

export interface CustomersListState {
  page: number
  pageSize: number
  search: string
  smsFilter: CustomerSmsFilter
}

export interface CustomersListSearchParams {
  page?: string
  search?: string
  deactivated?: string
  sms?: string
  size?: string
}

/** Reads the list params, clamping a hand-edited page to 1 or more and a size to 10..100. */
export function parseCustomersListParams(params: CustomersListSearchParams): CustomersListState {
  const rawPage = Math.floor(Number(params.page))
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1

  const rawSize = Math.floor(Number(params.size))
  const pageSize = Number.isFinite(rawSize) && rawSize > 0
    ? Math.min(MAX_CUSTOMERS_PAGE_SIZE, Math.max(MIN_CUSTOMERS_PAGE_SIZE, rawSize))
    : DEFAULT_CUSTOMERS_PAGE_SIZE

  // `?deactivated=1` is kept so existing links and bookmarks still work.
  const smsFilter: CustomerSmsFilter =
    params.sms === 'active' || params.sms === 'deactivated'
      ? params.sms
      : params.deactivated === '1'
        ? 'deactivated'
        : 'all'

  return { page, pageSize, search: params.search ?? '', smsFilter }
}

/** The list URL for a state. Defaults are left out, so the plain list is just /customers. */
export function buildCustomersListHref(state: CustomersListState): string {
  const params = new URLSearchParams()
  if (state.search) params.set('search', state.search)
  if (state.smsFilter !== 'all') params.set('sms', state.smsFilter)
  if (state.page > 1) params.set('page', String(state.page))
  if (state.pageSize !== DEFAULT_CUSTOMERS_PAGE_SIZE) params.set('size', String(state.pageSize))
  const query = params.toString()
  return query ? `${CUSTOMERS_LIST_PATH}?${query}` : CUSTOMERS_LIST_PATH
}

/** A customer's page, carrying the list it was opened from so its back button can return there. */
export function customerDetailHref(customerId: string, returnTo: string): string {
  return `/customers/${customerId}?returnTo=${encodeURIComponent(returnTo)}`
}
