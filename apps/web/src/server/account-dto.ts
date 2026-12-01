// Wire shapes of the account management server functions (task M03). PURE mapping from repository rows and manifests: no secret field exists in any of
// these types (no credential reference, no token, no claim), and the stored manifest copy is read leniently (`readAccountCapabilities`).
import type { AccountSummaryRow } from '@marketplace/db'
import { connectionState, enableRefusal, readAccountCapabilities, summariseScopes, type ConnectionState, type EnableRefusal } from '@marketplace/domain'
import type { CapabilityManifest } from '@marketplace/integrations'

export type ProviderDto = {
  key: string
  displayName: string
  description: string
  version: string
  /** Environments the owner can pick (`mock`, `sandbox`, `production`). */
  environments: string[]
  regions: string[]
  requiresRegion: boolean
  authMethods: string[]
  /** Scopes the provider asks for (names are not secrets). */
  scopes: string[]
  /** False: the provider has no OAuth flow in this build (it cannot be connected here). */
  connectable: boolean
  accountFields: CapabilityManifest['accountFields']
  capabilities: { operations: string[]; listingModes: string[]; inventoryUpdate: boolean; ordersPolling: boolean }
}

export type AccountDto = {
  id: string
  providerKey: string
  /** The provider's display name from the stored manifest copy; null when the copy is missing. */
  providerName: string | null
  label: string
  environment: 'mock' | 'sandbox' | 'production'
  region: string | null
  enabled: boolean
  connection: ConnectionState
  health: string
  /** Fixed machine code of the last check (`token_expired`, `scope_missing`, `disconnected` ...) or null. Never provider text. */
  healthReason: string | null
  lastCheckedAt: string | null
  /** The last SUCCESSFUL check (healthy or degraded). */
  lastSuccessfulCheckAt: string | null
  connectedAt: string | null
  disconnectedAt: string | null
  accessExpiresAt: string | null
  scopes: { granted: string[]; requested: string[]; missing: string[] }
  /** What the stored manifest copy declares; `known: false` means no copy (matrix columns then say `manifest_unavailable`). */
  capabilities: { known: boolean; providerVersion: string | null; operations: string[]; listingModes: string[]; inventoryUpdate: boolean; nativeIdempotency: boolean }
  listingCount: number
  /** Listings that may still be live at the provider; they stay when the account is disconnected. */
  remoteListingCount: number
  /** Null: the owner may enable it. Otherwise the reason the Enable action is refused. */
  enableBlockedBy: EnableRefusal | null
  version: number
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export function toProviderDto(manifest: CapabilityManifest, connectable: boolean): ProviderDto {
  return {
    key: manifest.key, displayName: manifest.displayName, description: manifest.description ?? '', version: manifest.version, environments: [...manifest.environments],
    regions: [...manifest.regions], requiresRegion: manifest.requiresRegion, authMethods: [...manifest.auth.methods], scopes: [...manifest.auth.scopes], connectable,
    accountFields: manifest.accountFields.map((f) => ({ ...f })),
    capabilities: { operations: [...manifest.operations], listingModes: [...manifest.listing.modes], inventoryUpdate: manifest.listing.inventoryUpdate, ordersPolling: manifest.orders.polling },
  }
}

export function toAccountDto(row: AccountSummaryRow): AccountDto {
  const caps = readAccountCapabilities(row.capabilities)
  const stored = row.capabilities as { auth?: { scopes?: unknown } } | null
  const requested = strings(stored?.auth?.scopes)
  const granted = strings(row.grantedScopes)
  const facts = { enabled: row.enabled, hasCredential: row.hasCredential, health: row.health as never }
  return {
    id: row.id, providerKey: row.providerKey, providerName: caps.displayName, label: row.displayName, environment: row.environment as AccountDto['environment'], region: row.region,
    enabled: row.enabled, connection: connectionState(facts), health: row.health, healthReason: row.healthReason, lastCheckedAt: iso(row.healthCheckedAt), lastSuccessfulCheckAt: iso(row.lastSyncAt),
    connectedAt: iso(row.connectedAt), disconnectedAt: iso(row.disconnectedAt), accessExpiresAt: iso(row.accessExpiresAt),
    scopes: { granted, requested, missing: [...summariseScopes(granted, requested).missing] },
    capabilities: { known: caps.known, providerVersion: caps.providerVersion, operations: [...caps.operations], listingModes: [...caps.modes], inventoryUpdate: caps.inventoryUpdate, nativeIdempotency: caps.nativeIdempotency },
    listingCount: row.listingCount, remoteListingCount: row.remoteListingCount, enableBlockedBy: row.enabled ? null : enableRefusal(facts), version: row.version,
  }
}

export type AccountsOverviewDto = {
  accounts: AccountDto[]
  /** Whether accounts can be connected and read at all: false when the credential key is missing or malformed (fixed code, no detail). */
  vault: { configured: boolean; code: 'vault_unconfigured' | 'vault_key_invalid' | null }
}

export type ManageAccountResultDto =
  | { ok: true; account: AccountDto }
  | { ok: false; code: 'version_conflict'; latest: AccountDto }
  | { ok: false; code: EnableRefusal }

export type BeginAccountAuthResultDto = { authorizationUrl: string }
export type CheckAccountHealthResultDto = { queued: true }
