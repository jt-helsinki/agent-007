import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import { schema, type Db } from '../src/index.ts'
import { testAppRoleUrl } from '../src/testing.ts'
import { ownerTestUrl } from '../test/test-env.ts'

/** The manifest copy the fixture accounts carry (the matrix columns come from it). */
export const MANIFEST = {
  schemaVersion: 1, key: 'mock', version: '1.0.0', displayName: 'Mock',
  operations: ['auth.health', 'listing.validate', 'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get', 'listing.list'],
  listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: false, nativeIdempotency: true, inventoryUpdate: true },
  limits: { titleMaxLength: 80, descriptionMaxLength: 1000, quantityMin: 1, quantityMax: 100, currencies: ['EUR', 'USD'], images: { max: 5, maxBytes: 1, mimeTypes: ['image/jpeg'] } },
  taxonomy: { policyKinds: ['shipping'] },
}

export type CapturedQuery = { text: string; params: unknown[] }

/** The APP role's database (what web and worker use) that remembers every statement it sent, for the EXPLAIN sweep. */
export function openAppDb(max = 6) {
  const owner = ownerTestUrl()
  if (!owner) throw new Error('DATABASE_URL is not set (apps/web/.env or the environment)')
  const pool = new pg.Pool({ connectionString: testAppRoleUrl(owner), max })
  const captured: CapturedQuery[] = []
  const db: Db = drizzle(pool, { schema, logger: { logQuery: (text, params) => void captured.push({ text, params }) } })
  return { db, pool, captured, close: () => pool.end() }
}

export function openOwnerPool(max = 4) {
  return new pg.Pool({ connectionString: ownerTestUrl(), max })
}

type PlanNode = { 'Node Type': string; 'Relation Name'?: string; Plans?: PlanNode[]; 'Plan Rows': number; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number }
const walk = (node: PlanNode, out: PlanNode[] = []): PlanNode[] => {
  out.push(node)
  for (const child of node.Plans ?? []) walk(child, out)
  return out
}

/** EXPLAIN ANALYZE of one captured read statement with its bound values (a SELECT has no side effect) and returns the plan nodes. Writes are never explained. */
export async function planOf(pool: pg.Pool, q: CapturedQuery): Promise<PlanNode[]> {
  if (!/^\s*(select|with)\b/i.test(q.text)) throw new Error('planOf: only reads are explained')
  const result = await pool.query(`explain (analyze, format json) ${q.text}`, q.params as unknown[])
  return walk((result.rows[0] as Record<string, [{ Plan: PlanNode }]>)['QUERY PLAN']![0]!.Plan)
}

/**
 * Sequential scans that point at a missing index: over a table of at least `minRows` rows (pg_class estimate) AND either selective (the scan KEEPS under
 * `keepBelow` of the rows: it reads the table to throw most of it away) or repeated (more than `maxLoops` loops: a scan per outer row, the shape of an N+1; a handful of loops, one per account for instance, is a plan choice).
 * A scan that feeds nearly the whole table into an aggregate, a join or a sort is the right plan and is not reported.
 */
export async function badSeqScans(pool: pg.Pool, q: CapturedQuery, minRows = 5000, keepBelow = 0.1, maxLoops = 10): Promise<string[]> {
  const found: string[] = []
  for (const node of (await planOf(pool, q)).filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'])) {
    const size = Number((await pool.query(`select reltuples::bigint as n from pg_class where relname = $1 and relnamespace = 'public'::regnamespace`, [node['Relation Name']])).rows[0]?.n ?? 0)
    if (size < minRows) continue
    const loops = node['Actual Loops'] ?? 1
    const kept = (node['Actual Rows'] ?? 0) * loops
    const scanned = kept + (node['Rows Removed by Filter'] ?? 0) * loops
    if (loops > maxLoops || (scanned > 0 && kept / scanned < keepBelow)) found.push(`${node['Relation Name']} (${size} rows, ${loops} loop(s), kept ${kept} of ${scanned})`)
  }
  return found
}
