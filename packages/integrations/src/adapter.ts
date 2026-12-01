// The MarketplaceAdapter interface (task M01, decision A08), the per-operation schemas, and the capability-gated caller.
// An adapter returns `Promise<Result<T>>` and does not throw for provider or user problems. Operations other than `checkHealth`
// are OPTIONAL: an adapter implements exactly the operations its manifest lists, and the core calls adapters ONLY through
// `callOperation`, which refuses an undeclared operation with `unsupported_capability` (no throw, no adapter call), validates the
// input (a malformed draft becomes field issues), validates the output, and converts a thrown exception into `internal`.
import type { z } from 'zod'
import type { AccountContext } from './account.ts'
import { accountContextSchema } from './account.ts'
import * as auth from './auth.ts'
import { type CapabilityManifest, supportsOperation } from './manifest.ts'
import { err, adapterErrorFromUnknown, failure, resultSchema, ok, type Result } from './errors.ts'
import * as listings from './listings.ts'
import * as orders from './orders.ts'
import * as reconcile from './reconcile.ts'
import * as taxonomy from './taxonomy.ts'
import { checkHealthInputSchema } from './auth.ts'
import { listingDraftSchema } from './draft.ts'
import { type AdapterOperation, isWriteOperation, OPERATION_METHODS, type OperationMethod } from './operations.ts'
import { buildReport, invalidShape, issuesFromZod, validationReportSchema, type ValidationReport } from './validation.ts'
import { z as zod } from 'zod'

type Spec<I extends z.ZodType, O extends z.ZodType> = { readonly input: I; readonly output: O }
const spec = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O): Spec<I, O> => ({ input, output })

/** Input and output schema of every operation. Single source for types, runtime checks and the contract test suite. */
export const OPERATION_SPECS = {
  'auth.begin': spec(auth.beginAuthInputSchema, auth.authStartSchema),
  'auth.complete': spec(auth.completeAuthInputSchema, auth.authGrantSchema),
  'auth.refresh': spec(auth.refreshAuthInputSchema, auth.authRefreshSchema),
  'auth.health': spec(checkHealthInputSchema, auth.connectionHealthSchema),
  'listing.validate': spec(zod.unknown(), validationReportSchema), // the draft is validated BY the operation: bad shapes become issues, not an error
  'taxonomy.search_categories': spec(taxonomy.searchCategoriesInputSchema, taxonomy.categoryPageSchema),
  'taxonomy.get_category': spec(taxonomy.getCategoryInputSchema, taxonomy.categorySchema),
  'taxonomy.get_attributes': spec(taxonomy.getCategoryInputSchema, taxonomy.attributeListSchema),
  'taxonomy.get_conditions': spec(taxonomy.getConditionsInputSchema, taxonomy.conditionListSchema),
  'taxonomy.get_policies': spec(taxonomy.getPoliciesInputSchema, taxonomy.policyListSchema),
  'listing.create': spec(listings.createListingInputSchema, listings.listingWriteResultSchema),
  'listing.update': spec(listings.updateListingInputSchema, listings.listingWriteResultSchema),
  'listing.end': spec(listings.endListingInputSchema, listings.listingWriteResultSchema),
  'listing.relist': spec(listings.relistListingInputSchema, listings.listingWriteResultSchema),
  'listing.get': spec(listings.getListingInputSchema, listings.remoteListingSchema),
  'listing.list': spec(listings.listListingsInputSchema, listings.remoteListingPageSchema),
  'listing.set_price': spec(listings.setPriceInputSchema, listings.listingWriteResultSchema),
  'listing.set_quantity': spec(listings.setQuantityInputSchema, listings.listingWriteResultSchema),
  'orders.list': spec(orders.listOrdersInputSchema, orders.orderPageSchema),
  'orders.get': spec(orders.getOrderInputSchema, orders.orderSchema),
  'reconcile.listings': spec(reconcile.reconcileListingsInputSchema, reconcile.reconcileListingsResultSchema),
  'reconcile.orders': spec(reconcile.reconcileOrdersInputSchema, reconcile.reconcileOrdersResultSchema),
} as const satisfies Record<AdapterOperation, Spec<z.ZodType, z.ZodType>>

export type OperationInput<O extends AdapterOperation> = z.input<(typeof OPERATION_SPECS)[O]['input']>
export type OperationOutput<O extends AdapterOperation> = z.output<(typeof OPERATION_SPECS)[O]['output']>

type Method<O extends AdapterOperation> = (ctx: AccountContext, input: z.output<(typeof OPERATION_SPECS)[O]['input']>) => Promise<Result<OperationOutput<O>>>

/** What an adapter implements. Only `manifest` and `checkHealth` are mandatory; the manifest lists the rest. */
export type MarketplaceAdapter = {
  readonly manifest: CapabilityManifest
  readonly checkHealth: Method<'auth.health'>
} & { readonly [O in Exclude<AdapterOperation, 'auth.health' | 'listing.validate'> as (typeof OPERATION_METHODS)[O]]?: Method<O> } & {
  readonly validateListing?: (ctx: AccountContext, draft: z.output<typeof listingDraftSchema>) => Promise<Result<ValidationReport>>
}

const NOT_DECLARED = (op: AdapterOperation) => err('unsupported_capability', { message: `The operation ${op} is not supported by this marketplace.` })

/**
 * The only way the core calls an adapter. Order: capability gate, context shape, input shape, call, output shape.
 * Never throws; every failure is a `Result`. Writes that fail unexpectedly are reported with `outcomeUnknown: true`.
 */
export async function callOperation<O extends AdapterOperation>(adapter: MarketplaceAdapter, operation: O, ctx: AccountContext, input: OperationInput<O>): Promise<Result<OperationOutput<O>>> {
  const write = isWriteOperation(operation)
  try {
    const method = (adapter as unknown as Record<string, unknown>)[OPERATION_METHODS[operation]]
    if (!supportsOperation(adapter.manifest, operation) || typeof method !== 'function') return NOT_DECLARED(operation)
    const scoped = accountContextSchema.safeParse({ accountId: ctx.accountId, scope: ctx.scope, ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }) })
    if (!scoped.success) return invalidShape(scoped.error)
    if (ctx.scope.providerKey !== adapter.manifest.key) return err('validation_rejected', { issues: [{ path: 'scope.providerKey', code: 'provider_mismatch', severity: 'error', message: 'The account belongs to a different provider.' }] })
    if (!adapter.manifest.environments.includes(ctx.scope.environment)) return err('validation_rejected', { issues: [{ path: 'scope.environment', code: 'environment_unsupported', severity: 'error', message: 'This provider does not support that environment.' }] })
    const specification = OPERATION_SPECS[operation]
    let parsedInput: unknown
    if (operation === 'listing.validate') {
      // User data: a malformed draft is a list of field issues in a normal report, never an error and never a throw.
      const draft = listingDraftSchema.safeParse(input)
      if (!draft.success) return ok(buildReport(issuesFromZod(draft.error), (ctx.now?.() ?? new Date()).toISOString())) as Result<OperationOutput<O>>
      parsedInput = draft.data
    } else {
      const parsed = specification.input.safeParse(input)
      if (!parsed.success) return invalidShape(parsed.error)
      parsedInput = parsed.data
    }
    const raw: unknown = await (method as (c: AccountContext, i: unknown) => Promise<unknown>).call(adapter, ctx, parsedInput)
    const checked = resultSchema(specification.output).safeParse(raw)
    if (!checked.success) return failure(adapterErrorFromUnknown(new Error('the adapter returned a result that does not match the contract'), { write }))
    return checked.data.ok ? ok(checked.data.value as OperationOutput<O>) : failure(checked.data.error)
  } catch (thrown) {
    return failure(adapterErrorFromUnknown(thrown, { write }))
  }
}
