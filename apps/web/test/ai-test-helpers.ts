// Fixtures for the AI suggestion tests (and the manual browser check): rows that C04 will later write. Test and dev only; never imported by production code.
import { randomUUID } from 'node:crypto'
import { getDb, schema } from '@marketplace/db'
import type { SuggestionContent } from '@marketplace/domain'

export async function setAiEnabled(workspaceId: string, enabled: boolean | 'invalid') {
  const db = getDb()
  const value = enabled === 'invalid' ? { enabled: 'yes' } : { enabled }
  await db.insert(schema.settings).values({ workspaceId, key: 'ai.enabled', value }).onConflictDoUpdate({ target: [schema.settings.workspaceId, schema.settings.key], set: { value } })
}

export const sampleContent: SuggestionContent = {
  title: 'Brass candle holder, two arm',
  description: 'Two-arm brass candle holder with a round base.',
  category: 'Homeware',
  condition: 'Used, good',
  keywords: ['brass', 'candle', 'holder'],
  attributes: { Material: 'Brass', Colour: 'Gold', 'Year made': null },
  defects: ['Light tarnish on the base'],
  verificationItems: ['Age', 'Whether it is solid brass', 'Height'],
  uncertainty: { condition: 'The back of the base is not visible in the photos.' },
}

export async function seedGeneration(workspaceId: string, productId: string, over: {
  status?: 'pending' | 'succeeded' | 'failed'
  content?: unknown
  createdAt?: Date
  error?: string | null
  costMicros?: bigint | null
  usage?: unknown
  provider?: string
  model?: string
} = {}) {
  const status = over.status ?? 'succeeded'
  const [row] = await getDb().insert(schema.aiGenerations).values({
    workspaceId, productId, inputHash: randomUUID(), provider: over.provider ?? 'fixture-provider', model: over.model ?? 'fixture-model', promptVersion: 'p1', schemaVersion: 1,
    rawResponse: status === 'succeeded' ? { secretRawMarker: 'RAW-PROVIDER-TEXT' } : null,
    validatedSuggestions: status === 'succeeded' ? (over.content === undefined ? sampleContent : over.content) : null,
    usage: over.usage === undefined ? (status === 'succeeded' ? { inputTokens: 1800, outputTokens: 420 } : null) : over.usage,
    costMicros: over.costMicros === undefined ? (status === 'succeeded' ? 12_300n : null) : over.costMicros,
    costCurrency: (over.costMicros === undefined ? status === 'succeeded' : over.costMicros !== null) ? 'EUR' : null,
    status, error: over.error ?? (status === 'failed' ? 'provider_timeout' : null),
    createdAt: over.createdAt ?? new Date(Date.now() - 3_600_000),
  }).returning()
  return row!
}
