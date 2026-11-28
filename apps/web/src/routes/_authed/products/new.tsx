import { createFileRoute, getRouteApi, useNavigate } from '@tanstack/react-router'
import { NewProductView } from '@/components/screens/new-product-view'
import { createProduct } from '../../../server/products'

export const Route = createFileRoute('/_authed/products/new')({
  head: () => ({ meta: [{ title: 'Add product · Marketplace Manager' }] }),
  component: NewProduct,
})

const authed = getRouteApi('/_authed')

function NewProduct() {
  const { workspace } = authed.useLoaderData()
  const { session } = authed.useRouteContext()
  const navigate = useNavigate()
  return (
    <NewProductView
      defaultCurrency={workspace.defaultCurrency}
      create={(input) => createProduct({ data: input })}
      afterCreate={() => session.queryClient.invalidateQueries({ queryKey: ['products'] })}
      open={(id) => navigate({ to: '/products/$id', params: { id } })}
    />
  )
}
