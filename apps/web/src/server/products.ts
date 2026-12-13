import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { mapErrors } from './fn-errors'
import { requireAuth } from './auth-middleware'
import * as I from './images.core'
import * as P from './products.core'
import { getStorage } from './storage'
import { requireWorkspace } from './workspace-middleware'
import {
  auditListInput, createProductInput, imageRefInput, listProductsInput, productIdInput, productImagesInput, reorderImagesInput, updateProductInput,
} from './product-schemas'

// Product server functions (task I05). The contract (inputs, outputs, errors) is docs/ui-data-contract.md. EVERY function lists
// requireAuth AND requireWorkspace (test/server-fn-guard.test.ts fails otherwise): the workspace comes from the session user's
// membership (`context.workspace`), never from the input. The bodies are the testable cores in *.core.ts (used only inside handlers, which
// Start removes from the browser bundle).

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** The caller's workspace (id, name, default currency, time zone). */
export const getWorkspaceInfo = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('getWorkspaceInfo', async () => context.workspace))

/** Products table page: server-side search, filters, sort, offset pagination, total. */
export const listProducts = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listProductsInput)
  .handler(({ data, context }) =>
    mapErrors('listProducts', async () => P.listProductsCore(getDb(), ctxOf(context), data)),
  )

/** Distinct categories and conditions in use (filter choices). */
export const getProductFacets = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('getProductFacets', async () => P.getFacetsCore(getDb(), ctxOf(context))))

/** One product with its images. */
export const getProduct = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(productIdInput)
  .handler(({ data, context }) =>
    mapErrors('getProduct', async () => P.getProductCore(getDb(), ctxOf(context), data.id)),
  )

/** Manual create: an UNLISTED draft; initial stock enters the inventory ledger. */
export const createProduct = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(createProductInput)
  .handler(({ data, context }) =>
    mapErrors('createProduct', async () => P.createProductCore(getDb(), ctxOf(context), data)),
  )

/** Version-checked edit: `{ ok: false, code: 'version_conflict', latest }` when the product changed since `expectedVersion`. */
export const updateProduct = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(updateProductInput)
  .handler(({ data, context }) =>
    mapErrors('updateProduct', async () => P.updateProductCore(getDb(), ctxOf(context), data)),
  )

/** Paginated change history of one product (newest first). */
export const listProductAudit = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(auditListInput)
  .handler(({ data, context }) =>
    mapErrors('listProductAudit', async () => P.listProductAuditCore(getDb(), ctxOf(context), data)),
  )

/** The images of one product in display order. */
export const listProductImages = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(productImagesInput)
  .handler(({ data, context }) =>
    mapErrors('listProductImages', async () => I.listImagesCore(getDb(), ctxOf(context), data.productId)),
  )

/** Sets the display order; `orderedImageIds` must be exactly the product's current image ids. */
export const reorderProductImages = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(reorderImagesInput)
  .handler(({ data, context }) =>
    mapErrors('reorderProductImages', async () => I.reorderImagesCore(getDb(), ctxOf(context), data)),
  )

export const setPrimaryProductImage = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(imageRefInput)
  .handler(({ data, context }) =>
    mapErrors('setPrimaryProductImage', async () => I.setPrimaryImageCore(getDb(), ctxOf(context), data)),
  )

/** Removes the image row. The files stay on disk (docs/storage.md). */
export const deleteProductImage = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(imageRefInput)
  .handler(({ data, context }) =>
    mapErrors('deleteProductImage', async () => I.deleteImageCore(getDb(), ctxOf(context), data)),
  )

/**
 * Task H08: deletes a product and purges its images and videos (rows and files). The product row stays hidden for history; a product with a live or
 * pending listing is refused (`product_listed`). Archiving a product never deletes media.
 */
export const deleteProduct = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(productIdInput)
  .handler(({ data, context }) =>
    mapErrors('deleteProduct', async () => I.deleteProductCore({ db: getDb(), storage: await getStorage().catch(() => null) }, ctxOf(context), { productId: data.id })),
  )
