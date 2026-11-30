// The provider registry (task C04): `AI_PROVIDER` selects a factory by exact key. Only `fixture` exists. An unset, empty or unknown value
// means AI is OFF (no request is served; nothing is sent anywhere). Adding a real provider later = one entry here, no other change.
import { createFixtureProvider, FIXTURE_PROVIDER_ID } from './fixture-provider.ts'
import type { AiProvider } from './provider.ts'

export type ProviderFactory = (context: { currency: string }) => AiProvider

const FACTORIES: Readonly<Record<string, ProviderFactory>> = Object.freeze({
  [FIXTURE_PROVIDER_ID]: ({ currency }) => createFixtureProvider({ currency }),
})

export const REGISTERED_PROVIDERS: readonly string[] = Object.freeze(Object.keys(FACTORIES))

/** The provider for an `AI_PROVIDER` value, or undefined (AI off). Exact, case-sensitive key lookup; inherited names (`constructor`) never match. */
export function resolveProvider(id: string | undefined, context: { currency: string }): AiProvider | undefined {
  if (id === undefined || id === '' || !Object.hasOwn(FACTORIES, id)) return undefined
  return FACTORIES[id]!(context)
}
