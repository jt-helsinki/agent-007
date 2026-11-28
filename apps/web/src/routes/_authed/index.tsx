import { createFileRoute } from '@tanstack/react-router'
import { OverviewView } from '@/components/screens/overview-view'
import { useProductCount } from '@/hooks/use-products'
import type { ListProductsInput } from '@/server/product-schemas'

// Overview: the route only wires the five count queries (the server's list totals) into the view.
export const Route = createFileRoute('/_authed/')({
  head: () => ({ meta: [{ title: 'Overview · Marketplace Manager' }] }),
  component: Overview,
})

const ALL: ListProductsInput = { pageSize: 1 }
const UNLISTED: ListProductsInput = { pageSize: 1, statuses: ['UNLISTED'] }
const LISTED: ListProductsInput = { pageSize: 1, statuses: ['LISTED'] }
const SOLD: ListProductsInput = { pageSize: 1, statuses: ['SOLD'] }
const NEEDS_REVIEW: ListProductsInput = { pageSize: 1, reviewStatuses: ['needs_review'] }

function Overview() {
  const { session, api } = Route.useRouteContext()
  return (
    <OverviewView
      all={useProductCount(session.queryClient, api, ALL)}
      unlisted={useProductCount(session.queryClient, api, UNLISTED)}
      listed={useProductCount(session.queryClient, api, LISTED)}
      sold={useProductCount(session.queryClient, api, SOLD)}
      review={useProductCount(session.queryClient, api, NEEDS_REVIEW)}
    />
  )
}
