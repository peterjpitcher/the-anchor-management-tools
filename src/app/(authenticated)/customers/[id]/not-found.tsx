import { Empty, PageLayout } from '@/ds'
import { CUSTOMERS_BACK_LABEL } from '../_shared/nav'

/** A customer id that matches no record: the 404 inside the app shell, with the way back. */
export default function CustomerNotFound(): React.JSX.Element {
  return (
    <PageLayout title="Customer" backButton={{ label: CUSTOMERS_BACK_LABEL, href: '/customers' }}>
      <Empty
        icon="search"
        title="We can't find that customer"
        description="The link may be old, or the record may have been deleted. Search for them from the customer list."
      />
    </PageLayout>
  )
}
