// The suite's instrument (task M02): wraps an adapter so every raw result is recorded BEFORE the capability gate sees it, then the
// suite calls it through `callOperation` like the core does. After each test `verify()` checks what the adapter really returned:
// no throw, a result that matches the operation schema (so no forged flags, no raw payload), and errors that are redacted.
import {
  adapterErrorSchema, callOperation, OPERATION_METHODS, OPERATION_SPECS, redactText, resultSchema,
  type AdapterError, type AdapterOperation, type MarketplaceAdapter, type OperationInput, type OperationOutput, type Result,
} from '../index.ts'
import type { ContractFixture } from './types.ts'

export class ContractFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractFailure'
  }
}
export function must(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ContractFailure(message)
}

type Raw = { readonly operation: AdapterOperation; readonly threw: boolean; readonly value: unknown }

export type Probe = {
  readonly fixture: ContractFixture
  /** Calls through the capability gate, the way the core does. */
  call<O extends AdapterOperation>(operation: O, input: OperationInput<O>): Promise<Result<OperationOutput<O>>>
  /** A fresh idempotency key. */
  key(): string
  readonly errors: readonly AdapterError[]
  /** Checks everything the adapter returned so far; throws `ContractFailure` listing the problems. */
  verify(): void
}

export function createProbe(fixture: ContractFixture): Probe {
  const raw: Raw[] = []
  const errors: AdapterError[] = []
  const source = fixture.adapter as unknown as Record<string, unknown>
  const spy: Record<string, unknown> = { manifest: fixture.adapter.manifest }
  for (const operation of Object.keys(OPERATION_METHODS) as AdapterOperation[]) {
    const name = OPERATION_METHODS[operation]
    const original = source[name]
    if (typeof original !== 'function') continue
    spy[name] = async (...args: unknown[]) => {
      try {
        const value: unknown = await (original as (...a: unknown[]) => unknown).apply(fixture.adapter, args)
        raw.push({ operation, threw: false, value })
        return value
      } catch (thrown) {
        raw.push({ operation, threw: true, value: thrown })
        throw thrown
      }
    }
  }
  let counter = 0
  return {
    fixture,
    async call(operation, input) {
      const result = await callOperation(spy as unknown as MarketplaceAdapter, operation, fixture.ctx, input)
      if (!result.ok) errors.push(result.error)
      return result
    },
    key: () => `contract-key-${(counter += 1)}-abcdef`,
    errors,
    verify() {
      const problems: string[] = []
      for (const entry of raw) {
        if (entry.threw) {
          problems.push(`${entry.operation} threw instead of returning a Result`)
          continue
        }
        const checked = resultSchema(OPERATION_SPECS[entry.operation].output).safeParse(entry.value)
        if (!checked.success) {
          const flag = (entry.value as { error?: unknown } | null)?.error
          const forged = flag !== undefined && !adapterErrorSchema.safeParse(flag).success
          problems.push(`${entry.operation} returned ${forged ? 'an error with forged or inconsistent flags or fields' : 'a result that does not match the contract'}`)
        }
      }
      for (const e of errors) {
        for (const text of [e.message, e.providerCode ?? '', ...(e.issues ?? []).map((i) => i.message)]) {
          // Redaction is idempotent: text that redaction would still change carries a token, email, long number or control character.
          if (redactText(text) !== text) problems.push(`error ${e.code} carries unredacted text`)
        }
      }
      const everything = JSON.stringify([raw.map((r) => (r.threw ? String(r.value) : r.value)), errors])
      for (const secret of fixture.secrets ?? []) if (secret.length > 0 && everything.includes(secret)) problems.push('a secret from the fixture appears in a result or error')
      if (problems.length > 0) throw new ContractFailure([...new Set(problems)].join('; '))
    },
  }
}

/** The value of a successful result, or a failure naming the error. */
export function need<T>(result: Result<T>, what: string): T {
  if (!result.ok) throw new ContractFailure(`${what}: expected success, got ${result.error.code}`)
  return result.value
}

/** The error of a failed result, or a failure. */
export function needError<T>(result: Result<T>, what: string): AdapterError {
  if (result.ok) throw new ContractFailure(`${what}: expected an error, got success`)
  return result.error
}
