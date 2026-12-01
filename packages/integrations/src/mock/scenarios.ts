// Scriptable fault injection for the mock provider (task M02). A scenario rule says: on this operation (optionally only on the Nth
// call, or only for this idempotency key) do THIS instead of plain success. Rules are evaluated in the order they were added, the
// first match wins, and each rule fires `times` times (default once). No timers: "recovery after a delay" is the injected clock.
import { ADAPTER_OPERATIONS, isWriteOperation, type AdapterOperation, type ValidationIssue } from '../index.ts'

export type Fault =
  /** Explicitly no fault: lets a script say "call 1 fails, call 2 is normal" while keeping the call counter honest. */
  | { readonly kind: 'success' }
  /** WRITES ONLY. The write IS APPLIED remotely, then the caller gets `timeout_after_write` (outcome unknown): reconcile must find it. */
  | { readonly kind: 'timeout_after_write' }
  /** Refused before anything is applied, with field issues (`validation_rejected`). Default issues: one on `title`. */
  | { readonly kind: 'reject_fields'; readonly issues?: readonly ValidationIssue[] }
  /** `rate_limited`. `sticky` (default): EVERY operation keeps failing until the injected clock has passed the window. */
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds?: number; readonly sticky?: boolean; readonly providerMessage?: string }
  /** `unavailable`, refused before processing (nothing applied). */
  | { readonly kind: 'unavailable'; readonly retryAfterSeconds?: number; readonly providerMessage?: string }
  /** The access token is rejected: every operation but auth fails with `auth_expired` until `auth.refresh` succeeds. */
  | { readonly kind: 'auth_expired' }
  /** `internal`. For a write, `applied` says whether the write took effect before the adapter failed (then the outcome is unknown). */
  | { readonly kind: 'internal'; readonly applied?: boolean; readonly providerMessage?: string }
  /** Paged operations only, and only when a cursor was sent: the cursor has expired (`conflict`, provider code `cursor_expired`). */
  | { readonly kind: 'cursor_expired' }
  /** Paged operations: answer with at most `size` items per page even when more were asked for (page boundaries). */
  | { readonly kind: 'short_page'; readonly size: number }
  /** `orders.list`: the page also repeats an order it already delivered (at-least-once delivery: same id, same content). */
  | { readonly kind: 'duplicate_order_delivery' }

export type ScenarioRule = {
  /** The operation, or `*` for every operation (the call number then counts all calls). */
  readonly operation: AdapterOperation | '*'
  readonly fault: Fault
  /** 1-based call numbers (counted per operation since the last reset). Omitted: every call. */
  readonly calls?: readonly number[]
  /** Only calls carrying this idempotency key. */
  readonly idempotencyKey?: string
  /** How many times the rule may fire. Default 1. `Infinity`: always. */
  readonly times?: number
}

export type CallInfo = { readonly idempotencyKey?: string; readonly cursor?: string | null }
export type FiredFault = { readonly operation: AdapterOperation; readonly call: number; readonly kind: Fault['kind'] }

const PAGED: readonly AdapterOperation[] = ['orders.list', 'taxonomy.search_categories', 'listing.list']

function validateRule(rule: ScenarioRule): void {
  if (rule.operation !== '*' && !(ADAPTER_OPERATIONS as readonly string[]).includes(rule.operation)) throw new TypeError(`unknown operation ${String(rule.operation)}`)
  const f = rule.fault
  if (f.kind === 'timeout_after_write' && !(rule.operation !== '*' && isWriteOperation(rule.operation))) throw new TypeError('timeout_after_write only applies to a named write operation')
  if (f.kind === 'cursor_expired' && !(rule.operation !== '*' && PAGED.includes(rule.operation))) throw new TypeError('cursor_expired only applies to a paged operation')
  if (f.kind === 'short_page' && !(rule.operation !== '*' && PAGED.includes(rule.operation))) throw new TypeError('short_page only applies to a paged operation')
  if (f.kind === 'short_page' && !(Number.isInteger(f.size) && f.size >= 1)) throw new TypeError('short_page needs a size of at least 1')
  if (f.kind === 'duplicate_order_delivery' && rule.operation !== 'orders.list') throw new TypeError('duplicate_order_delivery only applies to orders.list')
  if (rule.times !== undefined && !(rule.times === Infinity || (Number.isInteger(rule.times) && rule.times >= 1))) throw new TypeError('times must be a positive integer or Infinity')
  if (rule.calls !== undefined && !rule.calls.every((n) => Number.isInteger(n) && n >= 1)) throw new TypeError('calls are 1-based integers')
  if ((f.kind === 'rate_limited' || f.kind === 'unavailable') && f.retryAfterSeconds !== undefined && !(Number.isInteger(f.retryAfterSeconds) && f.retryAfterSeconds >= 0)) throw new TypeError('retryAfterSeconds must be a non-negative integer')
}

export type Scenarios = {
  /** Adds a rule at the end of the script. */
  add(rule: ScenarioRule): void
  /** The next call of `operation` gets `fault`. */
  next(operation: AdapterOperation | '*', fault: Fault): void
  /** Removes every rule (counters and history stay). */
  clear(): void
  /** Calls seen for an operation since the last reset (faulted calls included). */
  callCount(operation: AdapterOperation): number
  /** Every fault that fired, in order. */
  readonly fired: readonly FiredFault[]
  /** How many rules can still fire. */
  pending(): number
}

/** Internal engine: the provider asks `begin(op, info)` once per call. */
export type ScenarioEngine = Scenarios & {
  begin(operation: AdapterOperation, info: CallInfo): Fault | undefined
  reset(): void
}

export function createScenarios(): ScenarioEngine {
  let rules: { rule: ScenarioRule; left: number }[] = []
  const counts = new Map<AdapterOperation, number>()
  let total = 0
  const fired: FiredFault[] = []
  return {
    add(rule) {
      validateRule(rule)
      rules.push({ rule, left: rule.times ?? 1 })
    },
    next(operation, fault) {
      this.add({ operation, fault })
    },
    clear() {
      rules = []
    },
    callCount: (operation) => counts.get(operation) ?? 0,
    fired,
    pending: () => rules.filter((r) => r.left > 0).length,
    begin(operation, info) {
      const call = (counts.get(operation) ?? 0) + 1
      counts.set(operation, call)
      total += 1
      for (const entry of rules) {
        const { rule } = entry
        if (entry.left <= 0) continue
        if (rule.operation !== '*' && rule.operation !== operation) continue
        if (rule.calls !== undefined && !rule.calls.includes(rule.operation === '*' ? total : call)) continue
        if (rule.idempotencyKey !== undefined && rule.idempotencyKey !== info.idempotencyKey) continue
        if (rule.fault.kind === 'cursor_expired' && (info.cursor === undefined || info.cursor === null)) continue
        entry.left -= 1
        fired.push({ operation, call, kind: rule.fault.kind })
        return rule.fault
      }
      return undefined
    },
    reset() {
      rules = []
      counts.clear()
      total = 0
      fired.length = 0
    },
  }
}
