// Product data functions without TanStack Start, so Vitest runs them against real PostgreSQL. The server functions in products.ts
// are thin wrappers that add the middleware (requireAuth + requireWorkspace), validation and error mapping. `ctx` always comes
// from the middleware (session user and membership), never from the input.
import { createProduct, getProduct, listAudit, listProductFacets, listProductImages, listProducts, ProductError, updateProduct, type Db } from '@marketplace/db'
import { randomUUID } from 'node:crypto'
import type { Ctx } from './ctx'
import {
  pageCount, toAuditDto, toImageDto, toListItemDto, toProductDto,
  type ProductAuditDto, type ProductDetailDto, type ProductListDto, type UpdateProductResultDto,
} from './product-dto'
import type { z } from 'zod'
import type { auditListInput, createProductInput, listProductsInput, updateProductInput } from './product-schemas'

export type { Ctx }

export async function listProductsCore(db: Db, ctx: Ctx, input: z.output<typeof listProductsInput>): Promise<ProductListDto> {
  const result = await listProducts(db, ctx.workspace.id, input)
  return { items: result.items.map(toListItemDto), total: result.total, page: result.page, pageSize: result.pageSize, pageCount: pageCount(result.total, result.pageSize) }
}

export async function getProductCore(db: Db, ctx: Ctx, id: string): Promise<ProductDetailDto> {
  const row = await getProduct(db, ctx.workspace.id, id)
  if (!row) throw new ProductError('not_found')
  return { product: toProductDto(row), images: (await listProductImages(db, ctx.workspace.id, id)).map(toImageDto) }
}

export async function getFacetsCore(db: Db, ctx: Ctx) {
  return listProductFacets(db, ctx.workspace.id)
}

export async function createProductCore(db: Db, ctx: Ctx, input: z.output<typeof createProductInput>, correlationId: string = randomUUID()): Promise<ProductDetailDto> {
  const row = await createProduct(db, {
    workspaceId: ctx.workspace.id, actorUserId: ctx.userId, correlationId, source: 'ui', workspaceDefaultCurrency: ctx.workspace.defaultCurrency,
    sku: input.sku, originalTitle: input.originalTitle, title: input.title, description: input.description, keywords: input.keywords,
    category: input.category, condition: input.condition, attributes: input.attributes, cost: input.cost, defaultPrice: input.defaultPrice,
    currency: input.currency, location: input.location, initialStock: input.initialStock,
  })
  return { product: toProductDto(row), images: [] }
}

export async function updateProductCore(db: Db, ctx: Ctx, input: z.output<typeof updateProductInput>, correlationId: string = randomUUID()): Promise<UpdateProductResultDto> {
  const result = await updateProduct(db, {
    workspaceId: ctx.workspace.id, actorUserId: ctx.userId, correlationId, source: 'ui', id: input.id, expectedVersion: input.expectedVersion, patch: input.patch,
  })
  if (result.kind === 'conflict') return { ok: false, code: 'version_conflict', latest: toProductDto(result.latest) }
  if (result.kind === 'unchanged') return { ok: true, unchanged: true, product: toProductDto(result.product), changedFields: [], editImpact: { kind: 'none', invalidatesApproval: false } }
  return {
    ok: true, unchanged: false, product: toProductDto(result.product), changedFields: result.changedFields,
    editImpact: { kind: result.classification.kind, invalidatesApproval: result.classification.invalidatesApproval },
  }
}

export async function listProductAuditCore(db: Db, ctx: Ctx, input: z.output<typeof auditListInput>): Promise<ProductAuditDto> {
  if (!(await getProduct(db, ctx.workspace.id, input.productId))) throw new ProductError('not_found')
  const pageSize = input.pageSize ?? 25
  const page = input.page ?? 1
  const result = await listAudit(db, { workspaceId: ctx.workspace.id, targetType: 'product', targetId: input.productId, page, pageSize })
  return { items: result.items.map(toAuditDto), total: result.total, page, pageSize: Math.min(pageSize, 100), pageCount: pageCount(result.total, Math.min(pageSize, 100)) }
}
