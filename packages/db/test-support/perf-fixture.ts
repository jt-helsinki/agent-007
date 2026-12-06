// Deterministic load fixture (task H05): 10,000 products, 30,000 listings over four mock accounts, orders with lines, finance entries, ledger
// movements, conflicts, listing revisions and command intents, and image METADATA (no files). Everything is bulk-inserted with set-based SQL
// (`generate_series`, in chunks), so Node never holds the rows: the memory is the connection's and the time is bounded by the database.
//
// Deterministic: every value is a function of the row index and the seed through `hashtextextended` (ids are `md5(seed:tag:i)::uuid`, dates count
// back from FIXTURE_BASE, not from the clock). The same seed on the same PostgreSQL major version yields the same rows.
//
// Dedicated test database only: the loader TRUNCATES every table first, and `truncateAllPublicTables` refuses any database that is not the
// guarded test database (marketplace_test or marketplace_test_<suffix>). Never point it at anything else. Any failure throws, naming the step.
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'

/** Dates in the fixture count back from here (a fixed instant, so reports over the fixture have a fixed interval). */
export const FIXTURE_BASE = '2026-06-01T00:00:00Z'
/** Orders cover the twelve months before FIXTURE_BASE. */
export const FIXTURE_ORDER_RANGE = { from: '2025-06-01', to: '2026-05-31' } as const

export type PerfFixtureOptions = {
  readonly products?: number
  readonly accounts?: number
  /** Listings per product (at most `accounts`): products x listingsPerProduct listings in total. */
  readonly listingsPerProduct?: number
  readonly orders?: number
  readonly seed?: string
  /** Manifest copy stored in `marketplace_accounts.capabilities` (the matrix columns come from it). Default `{}`. */
  readonly capabilities?: Record<string, unknown>
  /** Rows per INSERT ... SELECT (bounds the size of one statement's transaction). */
  readonly chunk?: number
}

export type PerfFixture = {
  readonly workspaceId: string
  readonly userId: string
  readonly accountIds: readonly string[]
  readonly seed: string
  readonly counts: Readonly<Record<string, number>>
  readonly timingsMs: Readonly<Record<string, number>>
  /** The id of product `i` (1-based); its SKU is `P-<i>`, a listing's external id `EL-<account index>-<i>`. */
  readonly productId: (i: number) => string
}

export const FIXTURE_DEFAULTS = { products: 10_000, accounts: 4, listingsPerProduct: 3, orders: 15_000, seed: 'h05', chunk: 5_000 } as const

const PROVIDERS = ['mock', 'mock', 'mock_ledger', 'mock_ledger'] as const
const ADJECTIVES = ['Vintage', 'Brass', 'Retro', 'Antique', 'Rustic', 'Modern', 'Mid-century', 'Handmade', 'Ceramic', 'Walnut', 'Enamel', 'Linen']
const NOUNS = ['lamp', 'vase', 'teapot', 'stool', 'mirror', 'clock', 'bowl', 'radio', 'chair', 'tray', 'candle holder', 'poster']
const CATEGORIES = ['lighting', 'homeware', 'furniture', 'decor', 'kitchen', 'audio', 'books', 'toys', 'art', 'jewellery', 'garden', 'tools']
const CONDITIONS = ['new', 'like_new', 'good', 'used']

const sqlArray = (values: readonly string[]) => `array[${values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ')}]`
const assertInt = (name: string, value: number, min: number, max: number) => {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`perf fixture: ${name} must be an integer from ${min} to ${max}, got ${value}`)
}

export async function loadPerfFixture(pool: Pool, options: PerfFixtureOptions = {}): Promise<PerfFixture> {
  const products = options.products ?? FIXTURE_DEFAULTS.products
  const accounts = options.accounts ?? FIXTURE_DEFAULTS.accounts
  const lpp = options.listingsPerProduct ?? FIXTURE_DEFAULTS.listingsPerProduct
  const orders = options.orders ?? FIXTURE_DEFAULTS.orders
  const seed = options.seed ?? FIXTURE_DEFAULTS.seed
  const chunk = options.chunk ?? FIXTURE_DEFAULTS.chunk
  assertInt('products', products, 1, 200_000)
  assertInt('accounts', accounts, 1, 8)
  assertInt('listingsPerProduct', lpp, 1, accounts)
  assertInt('orders', orders, 0, 200_000)
  assertInt('chunk', chunk, 100, 50_000)
  if (!/^[a-z0-9]{1,16}$/.test(seed)) throw new RangeError('perf fixture: seed must be 1 to 16 lowercase letters or digits')

  const counts: Record<string, number> = {}
  const timingsMs: Record<string, number> = {}
  const step = async (name: string, text: string, params: unknown[] = []): Promise<void> => {
    const started = performance.now()
    try {
      const result = await pool.query(text, params)
      counts[name] = (counts[name] ?? 0) + (result.rowCount ?? 0)
    } catch (error) {
      throw new Error(`perf fixture step "${name}" failed: ${(error as Error).message}`, { cause: error })
    }
    timingsMs[name] = (timingsMs[name] ?? 0) + Math.round(performance.now() - started)
  }
  /** Runs a statement over [1, total] in chunks; the text uses $1 and $2 (inclusive bounds) and `i` as the series name. */
  const chunked = async (name: string, total: number, text: string) => {
    for (let from = 1; from <= total; from += chunk) await step(name, text, [from, Math.min(total, from + chunk - 1)])
  }

  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)

  // h(tag, n, mod): a deterministic non-negative pseudo-random integer below `mod`.
  const h = (tag: string, n: string, mod: number | string) => `((hashtextextended('${seed}:${tag}:' || (${n}), 0) & 9223372036854775807) % (${mod}))`
  // RFC 4122 shape (version 4, variant 8): zod's uuid() in the job payloads refuses anything else.
  const uid = (tag: string, n: string) => `overlay(overlay(md5('${seed}:${tag}:' || (${n})) placing '4' from 13) placing '8' from 17)::uuid`
  const base = `'${FIXTURE_BASE}'::timestamptz`

  const ws = (await pool.query(`insert into workspaces (id, name, default_currency, timezone) values (${uid('ws', '0')}, 'Perf fixture', 'EUR', 'Europe/Helsinki') returning id`)).rows[0].id as string
  counts.workspaces = 1
  const userId = (await pool.query(`insert into "user" (id, name, email) values (${uid('user', '0')}, 'Fixture owner', $1) returning id`, [`fixture-${seed}@example.test`])).rows[0].id as string
  counts.users = 1
  await step('accounts', `
    insert into marketplace_accounts (id, workspace_id, provider_key, display_name, external_account_id, environment, credential_ref, capabilities, enabled, health, connected_at, last_sync_at)
    select ${uid('account', 'a')}, $1, (${sqlArray(PROVIDERS)})[1 + a % ${PROVIDERS.length}], 'Fixture shop ' || (a + 1), 'fx-acct-' || a, 'mock', 'mock-ref', $2::jsonb, true, 'healthy', ${base}, ${base}
    from generate_series(0, ${accounts - 1}) a`, [ws, JSON.stringify(options.capabilities ?? {})])
  const accountIds = (await pool.query(`select id from marketplace_accounts order by external_account_id`)).rows.map((r) => r.id as string)

  // ------------------------------------------------------------------------------------------------------------------------ products
  // bucket 0-1: SOLD (stock 0); 2-8: UNLISTED; 9-19: LISTED. Two percent are archived.
  await chunked('products', products, `
    insert into products (id, workspace_id, sku, original_title, title, description, keywords, category, condition, attributes, cost_minor, default_price_minor, currency,
                          on_hand, status, review_status, archived_at, created_at, updated_at)
    select ${uid('product', 'i')}, '${ws}', 'P-' || i, 'IMG batch ' || i,
      case when ${h('title', 'i', 10)} = 0 then null else (${sqlArray(ADJECTIVES)})[1 + ${h('adj', 'i', ADJECTIVES.length)}] || ' ' || (${sqlArray(NOUNS)})[1 + ${h('noun', 'i', NOUNS.length)}] || ' no. ' || i end,
      'Fixture description of product ' || i,
      array[lower((${sqlArray(ADJECTIVES)})[1 + ${h('adj', 'i', ADJECTIVES.length)}]), 'fixture', 'k' || ${h('kw', 'i', 50)}],
      (${sqlArray(CATEGORIES)})[1 + ${h('cat', 'i', CATEGORIES.length)}], (${sqlArray(CONDITIONS)})[1 + ${h('cond', 'i', CONDITIONS.length)}],
      jsonb_build_object('colour', (array['red','blue','green','black'])[1 + ${h('colour', 'i', 4)}]),
      (200 + ${h('cost', 'i', 4000)})::bigint, (500 + ${h('price', 'i', 12000)})::bigint, 'EUR',
      case when ${h('status', 'i', 20)} < 2 then 0 else 1 + ${h('stock', 'i', 5)} end,
      (case when ${h('status', 'i', 20)} < 2 then 'SOLD' when ${h('status', 'i', 20)} < 9 then 'UNLISTED' else 'LISTED' end)::product_status,
      case when ${h('review', 'i', 10)} < 6 then 'approved' when ${h('review', 'i', 10)} < 8 then 'needs_review' else 'draft' end,
      case when ${h('arch', 'i', 50)} = 0 then ${base} - interval '10 days' else null end,
      ${base} - make_interval(mins => i * 37), ${base} - make_interval(mins => i * 37) + make_interval(mins => ${h('upd', 'i', 30)}::int)
    from generate_series($1::int, $2::int) i`)

  // ----------------------------------------------------------------------------------------------------------------------- listings
  await chunked('listings', products, `
    insert into listings (id, workspace_id, product_id, account_id, external_listing_id, external_offer_id, remote_revision, desired_state, observed_state, operation_state,
                          desired_quantity, observed_quantity, price_minor, currency, drift, last_observed_at, published_at, created_at, updated_at)
    select ${uid('listing', "i * 10 + k")}, '${ws}', p.id, acct.id,
      case when s.observed in ('active', 'inactive', 'sold') then 'EL-' || ((i + k) % ${accounts}) || '-' || i end,
      case when s.observed in ('active', 'inactive', 'sold') then 'EO-' || ((i + k) % ${accounts}) || '-' || i end,
      case when s.observed in ('active', 'inactive', 'sold') then 'r1' end,
      (case when s.observed = 'active' then 'active' else 'inactive' end)::listing_desired_state, s.observed::listing_observed_state,
      (case when ${h('op', 'i * 10 + k', 200)} = 0 then 'failed' else 'idle' end)::listing_operation_state,
      case when s.observed = 'active' then p.on_hand end,
      case when s.observed = 'active' then (case when s.drift then p.on_hand + 1 else p.on_hand end) end,
      p.default_price_minor, 'EUR', s.drift, case when s.observed <> 'unknown' then ${base} end,
      case when s.observed = 'active' then ${base} - interval '3 days' end, p.created_at, p.updated_at
    from generate_series($1::int, $2::int) i
    cross join generate_series(0, ${lpp - 1}) k
    join products p on p.id = ${uid('product', 'i')}
    join marketplace_accounts acct on acct.id = ${uid('account', `(i + k) % ${accounts}`)}
    cross join lateral (select
      case p.status
        when 'LISTED' then (case when ${h('ls', 'i * 10 + k', 10)} < 7 then 'active' when ${h('ls', 'i * 10 + k', 10)} < 9 then 'inactive' else 'draft' end)
        when 'UNLISTED' then (case when ${h('ls', 'i * 10 + k', 10)} < 3 then 'draft' when ${h('ls', 'i * 10 + k', 10)} < 5 then 'unknown' else 'inactive' end)
        else (case when ${h('ls', 'i * 10 + k', 10)} < 4 then 'sold' else 'inactive' end) end as observed,
      ${h('drift', 'i * 10 + k', 33)} = 0 as drift) s`)

  // Approved revisions for a third of the active listings and the published pointer; recent command intents for some listings.
  await step('listing_revisions', `
    insert into listing_revisions (id, workspace_id, listing_id, revision_number, product_version, payload, schema_version, payload_hash, approved_by, approved_at, created_at)
    select ${uid('revision', 'l.id')}, '${ws}', l.id, 1, 1, '{"title":"fixture"}'::jsonb, 1, md5('${seed}:rev:' || l.id) || md5('${seed}:rev2:' || l.id), $1, ${base} - interval '5 days', ${base} - interval '5 days'
    from listings l where l.observed_state = 'active' and ${h('rev', 'l.id', 3)} = 0`, [userId])
  await step('listing_published_revision', `
    update listings l set published_revision_id = r.id from listing_revisions r where r.listing_id = l.id`)
  await step('operation_intents', `
    insert into operation_intents (id, workspace_id, operation_key, operation_type, listing_id, target_type, target_id, status, completed_at, created_at)
    select ${uid('intent', 'l.id')}, '${ws}', 'fx:intent:' || l.id, (array['listing.publish', 'listing.update', 'listing.delist'])[1 + ${h('op', 'l.id', 3)}], l.id, 'listing', l.id, 'succeeded', ${base} - interval '2 days', ${base} - interval '2 days'
    from listings l where ${h('intent', 'l.id', 15)} = 0`)

  // ---------------------------------------------------------------------------------------------------------------- image metadata
  await chunked('product_images', products, `
    insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, is_primary, upload_state, variants, created_at)
    select ${uid('image', 'i * 10 + n')}, '${ws}', p.id, 'originals/${ws}/' || p.id || '/' || ${uid('imagekey', 'i * 10 + n')} || '.jpg',
      md5('${seed}:sha:' || i || ':' || n) || md5('${seed}:sha2:' || i || ':' || n), 'image/jpeg', 200000 + ${h('bytes', 'i * 10 + n', 3000000)}, n, n = 0, 'uploaded',
      jsonb_build_array(jsonb_build_object('variant', 'thumb-320', 'key', 'derivatives/${ws}/' || p.id || '/' || ${uid('imagekey', 'i * 10 + n')} || '/thumb-320.jpg', 'mime', 'image/jpeg', 'width', 320, 'height', 240, 'bytes', 15000,
        'sha256', md5('${seed}:v:' || i || ':' || n) || md5('${seed}:v2:' || i || ':' || n), 'recipe', 'fixture')),
      p.created_at
    from generate_series($1::int, $2::int) i
    cross join generate_series(0, 1) n
    join products p on p.id = ${uid('product', 'i')}
    where ${h('noimg', 'i', 20)} <> 0`)

  // ----------------------------------------------------------------------------------------------------------------------- orders
  // 85% paid, 8% pending, 4% refunded, 3% cancelled. Order j has one line, and orders with j % 4 = 0 have a second one.
  await chunked('customer_orders', orders, `
    insert into customer_orders (id, workspace_id, account_id, external_order_id, ordered_at, payment_state, cancellation_state, fulfilment_state, buyer_ref, currency, paid_at, external_updated_at, created_at)
    select ${uid('order', 'j')}, '${ws}', ${uid('account', h('oacct', 'j', accounts))}, 'EXT-' || j, o.at,
      o.pay, case when o.bucket >= 97 then 'cancelled' else 'none' end,
      case when o.pay = 'paid' then (array['unfulfilled', 'shipped', 'shipped', 'delivered'])[1 + ${h('ful', 'j', 4)}] else 'unfulfilled' end,
      'buyer-' || ${h('buyer', 'j', 6000)}, 'EUR', case when o.pay in ('paid', 'refunded') then o.at end, o.at, o.at
    from generate_series($1::int, $2::int) j
    cross join lateral (select ${h('pay', 'j', 100)} as bucket,
      ${base} - make_interval(mins => (j::bigint * 525600 / ${Math.max(orders, 1)})::int + ${h('jitter', 'j', 20)}::int) as at,
      case when ${h('pay', 'j', 100)} < 85 then 'paid' when ${h('pay', 'j', 100)} < 93 then 'pending' when ${h('pay', 'j', 100)} < 97 then 'refunded' else 'pending' end as pay) o`)
  const lineInsert = (suffix: 'L1' | 'L2', where: string) => `
    insert into order_lines (id, workspace_id, order_id, product_id, external_line_id, title_snapshot, external_sku, sku_snapshot, category_snapshot, cost_snapshot_minor, cost_snapshot_currency, quantity, unit_price_minor, currency, created_at)
    select ${uid('line', `j || '${suffix}'`)}, '${ws}', o.id, p.id, '${suffix}', coalesce(p.title, p.original_title), p.sku, p.sku, p.category, p.cost_minor, 'EUR',
      case when ${h('qty', `j || '${suffix}'`, 20)} = 0 then 2 else 1 end, p.default_price_minor, 'EUR', o.ordered_at
    from generate_series($1::int, $2::int) j
    join customer_orders o on o.id = ${uid('order', 'j')}
    join products p on p.id = ${uid('product', `1 + ${h('lp', `j || '${suffix}'`, products)}`)}
    ${where}`
  await chunked('order_lines', orders, lineInsert('L1', ''))
  await chunked('order_lines', orders, lineInsert('L2', 'where j % 4 = 0'))
  await step('order_totals', `
    update customer_orders o set total_minor = t.total from (select order_id, sum(quantity * unit_price_minor) as total from order_lines group by order_id) t where t.order_id = o.id`)
  // The first 200 two-unit lines of paid orders were only half available: an open conflict (one unit allocated, one not).
  await step('order_conflicts', `
    insert into order_conflicts (id, workspace_id, order_id, order_line_id, product_id, requested_quantity, allocated_quantity, unfulfilled_quantity, status, created_at)
    select ${uid('conflict', 'l.id')}, '${ws}', l.order_id, l.id, l.product_id, 2, 1, 1, 'open', l.created_at
    from order_lines l join customer_orders o on o.id = l.order_id where l.quantity = 2 and o.payment_state = 'paid' order by l.created_at limit 200`)
  // The ledger: a sale movement per line of a paid or refunded order, then the initial stock that makes every product's ledger sum to on_hand.
  await step('sale_movements', `
    insert into inventory_movements (id, workspace_id, product_id, on_hand_delta, reason, order_line_id, idempotency_key, created_at)
    select ${uid('sale', 'l.id')}, '${ws}', l.product_id, -coalesce(c.allocated_quantity, l.quantity), 'sale', l.id, 'fx:sale:' || l.id, l.created_at
    from order_lines l join customer_orders o on o.id = l.order_id left join order_conflicts c on c.order_line_id = l.id
    where o.payment_state in ('paid', 'refunded') and l.product_id is not null`)
  await step('initial_stock', `
    insert into inventory_movements (id, workspace_id, product_id, on_hand_delta, reason, idempotency_key, created_at)
    select ${uid('init', 'p.id')}, '${ws}', p.id, p.on_hand + coalesce(s.sold, 0), 'initial_stock', 'fx:init:' || p.id, p.created_at
    from products p left join (select product_id, -sum(on_hand_delta)::int as sold from inventory_movements where reason = 'sale' group by product_id) s on s.product_id = p.id
    where p.on_hand + coalesce(s.sold, 0) > 0`)
  // Finance: revenue and a 12% fee per line, a refund per line of a refunded order, shipping on half the orders.
  await step('financial_entries_lines', `
    insert into financial_entries (id, workspace_id, account_id, order_id, order_line_id, entry_type, currency, amount_minor, effective_at, source, source_ref)
    select ${uid('fin', "l.id || e.t")}, '${ws}', o.account_id, o.id, l.id, e.t, 'EUR',
      case e.t when 'revenue' then l.quantity * l.unit_price_minor when 'fee' then -(l.quantity * l.unit_price_minor * 12 / 100) else -(l.quantity * l.unit_price_minor) end,
      o.ordered_at, 'orders.poll', 'fx:' || e.t || ':' || l.id
    from order_lines l join customer_orders o on o.id = l.order_id
    cross join (values ('revenue'), ('fee'), ('refund')) e(t)
    where o.payment_state in ('paid', 'refunded') and (e.t <> 'refund' or o.payment_state = 'refunded')`)
  await step('financial_entries_shipping', `
    insert into financial_entries (id, workspace_id, account_id, order_id, entry_type, currency, amount_minor, effective_at, source, source_ref)
    select ${uid('fin', "o.id || 'ship'")}, '${ws}', o.account_id, o.id, 'shipping', 'EUR', 300 + ${h('ship', 'o.id', 500)}, o.ordered_at, 'orders.poll', 'fx:ship:' || o.id
    from customer_orders o where o.payment_state in ('paid', 'refunded') and ${h('shipyes', 'o.id', 2)} = 0`)

  await pool.query('analyze') // what autovacuum would have done on a database this size
  const [{ listings, products: productCount }] = (await pool.query(`select (select count(*)::int from listings) as listings, (select count(*)::int from products) as products`)).rows
  if (productCount !== products || listings !== products * lpp) throw new Error(`perf fixture: expected ${products} products and ${products * lpp} listings, found ${productCount} and ${listings}`)
  for (const table of ['products', 'listings', 'product_images', 'customer_orders', 'order_lines', 'order_conflicts', 'inventory_movements', 'financial_entries', 'listing_revisions', 'operation_intents']) {
    counts[table] = (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
  }
  return { workspaceId: ws, userId, accountIds, seed, counts, timingsMs, productId: (i) => fixtureProductId(seed, i) }
}

/** The id of fixture product `i` (1-based) for a seed: the same `md5(seed:product:i)` the SQL computes, formatted as a uuid. */
export function fixtureProductId(seed: string, i: number): string {
  const hex = createHash('md5').update(`${seed}:product:${i}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`
}
