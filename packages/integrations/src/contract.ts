// Conformance skeleton (task M01). `assertAdapterContract` is what the M02 mock and every later provider run in their own tests;
// the full behavioural suite (success, timeout after write, rejected fields, pagination, rate limits, duplicate orders) is M02.
// Here: the manifest, the declared-versus-implemented operation set, the capability gate, and the error and redaction shapes.
import type { AccountContext } from './account.ts'
import { callOperation, type MarketplaceAdapter } from './adapter.ts'
import { ADAPTER_ERROR_CODES, ADAPTER_ERROR_FLAGS, adapterError, adapterErrorSchema, type AdapterErrorCode } from './errors.ts'
import { capabilityManifestSchema } from './manifest.ts'
import { ADAPTER_OPERATIONS, OPERATION_METHODS } from './operations.ts'
import { redactText } from './redact.ts'

export class ContractViolation extends Error {
  readonly problems: readonly string[]
  constructor(problems: readonly string[]) {
    super(`adapter contract violated (${problems.length}): ${problems.join('; ')}`)
    this.name = 'ContractViolation'
    this.problems = problems
  }
}

const CANARY = 'Bearer abcdef0123456789abcdef0123456789 user@example.com 1234567890123456'

/** Returns every contract problem found (empty: conforms). Never throws, makes no network call. */
export async function checkAdapterContract(adapter: MarketplaceAdapter): Promise<string[]> {
  const problems: string[] = []
  const parsed = capabilityManifestSchema.safeParse(adapter.manifest)
  if (!parsed.success) {
    return parsed.error.issues.map((i) => `manifest ${i.path.join('.') || '$'}: ${i.message}`)
  }
  const manifest = parsed.data
  const record = adapter as unknown as Record<string, unknown>
  for (const op of ADAPTER_OPERATIONS) {
    const declared = manifest.operations.includes(op)
    const implemented = typeof record[OPERATION_METHODS[op]] === 'function'
    if (declared && !implemented) problems.push(`${op} is declared but ${OPERATION_METHODS[op]} is not implemented`)
    if (!declared && implemented) problems.push(`${OPERATION_METHODS[op]} is implemented but ${op} is not declared`)
  }
  // Capability gate: an undeclared operation is refused through the result, not by throwing and not by calling the adapter.
  const ctx: AccountContext = {
    accountId: '00000000-0000-4000-8000-000000000001',
    scope: { providerKey: manifest.key, externalAccountId: 'contract-check', region: manifest.regions[0] ?? null, environment: manifest.environments[0] ?? 'mock', credentialRef: null, grantedScopes: [] },
  }
  for (const op of ADAPTER_OPERATIONS.filter((o) => !manifest.operations.includes(o))) {
    try {
      const result = await callOperation(adapter, op, ctx, {} as never)
      if (result.ok || result.error.code !== 'unsupported_capability') problems.push(`${op} is not declared but was not refused with unsupported_capability`)
    } catch {
      problems.push(`${op} is not declared and the call threw instead of returning unsupported_capability`)
    }
  }
  // Error shapes: every code builds a valid, flag-consistent, redacted error.
  for (const code of ADAPTER_ERROR_CODES) problems.push(...checkErrorShape(code))
  return problems
}

function checkErrorShape(code: AdapterErrorCode): string[] {
  const problems: string[] = []
  const details = code === 'validation_rejected'
    ? { message: CANARY, issues: [{ path: 'title', code: 'title_required', severity: 'error' as const, message: CANARY }] }
    : { message: CANARY }
  const e = adapterError(code, details)
  if (!adapterErrorSchema.safeParse(e).success) problems.push(`error ${code} does not match the error schema`)
  if (e.retryable !== ADAPTER_ERROR_FLAGS[code].retryable) problems.push(`error ${code} has the wrong retryable flag`)
  if (/abcdef0123456789|user@example|1234567890/.test(JSON.stringify(e))) problems.push(`error ${code} leaked a canary secret, email or number`)
  if (redactText(e.message) !== e.message) problems.push(`error ${code} message is not stable under redaction`)
  return problems
}

/** Throws `ContractViolation` listing every problem. Use in an adapter's own test: `await assertAdapterContract(adapter)`. */
export async function assertAdapterContract(adapter: MarketplaceAdapter): Promise<void> {
  const problems = await checkAdapterContract(adapter)
  if (problems.length > 0) throw new ContractViolation(problems)
}
