// The database refuses malformed account, credential and OAuth-attempt rows (task M03): each constraint is proven by a violating row.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { marketplaceCredentials, marketplaceOauthStates } from '../src/schema/index.ts'
import { truncateAllPublicTables } from '../src/testing.ts'
import { expectDbError, newAccount, newUser, newWorkspace, openDb, PG, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb()
let wsId: string
let userId: string
const blob = Buffer.alloc(40, 1)
const cred = (over: Partial<typeof marketplaceCredentials.$inferInsert> = {}) =>
  db.insert(marketplaceCredentials).values({ workspaceId: wsId, accountId: randomUUID(), ref: 'ref-1', keyId: 'k1', sealed: blob, ...over })
const state = (over: Partial<typeof marketplaceOauthStates.$inferInsert> = {}) =>
  db.insert(marketplaceOauthStates).values({
    workspaceId: wsId, userId, sessionId: randomUUID(), providerKey: 'mock', environment: 'mock', accountId: randomUUID(), redirectUri: 'https://a.test/cb', stateHash: 'a'.repeat(64), keyId: 'k1', sealedVerifier: blob,
    expiresAt: new Date(Date.now() + 600_000), ...over,
  })

beforeAll(() => restoreSingleWorkspace(pool))
afterAll(async () => {
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  wsId = (await newWorkspace(db)).id
  userId = (await newUser(db)).id
})

describe('marketplace_accounts (task M03 columns)', () => {
  it('keeps granted scopes an array and the health reason a short machine code', async () => {
    await expectDbError(newAccount(db, wsId, { grantedScopes: { a: 1 } as never }), { code: PG.check, constraint: 'marketplace_accounts_granted_scopes_is_array' })
    await expectDbError(newAccount(db, wsId, { healthReason: 'Not A Code' }), { code: PG.check, constraint: 'marketplace_accounts_health_reason_format' })
  })
})

describe('marketplace_credentials', () => {
  it('has one blob per account and reference', async () => {
    const accountId = randomUUID()
    await cred({ accountId })
    await expectDbError(cred({ accountId }), { code: PG.unique, constraint: 'marketplace_credentials_account_ref_unique' })
  })
  it('refuses a malformed reference, key id and blob size', async () => {
    await expectDbError(cred({ ref: 'has space' }), { code: PG.check, constraint: 'marketplace_credentials_ref_format' })
    await expectDbError(cred({ keyId: 'K 1' }), { code: PG.check, constraint: 'marketplace_credentials_key_id_format' })
    await expectDbError(cred({ sealed: Buffer.alloc(10) }), { code: PG.check, constraint: 'marketplace_credentials_sealed_size' })
    await expectDbError(cred({ sealed: Buffer.alloc(16385) }), { code: PG.check, constraint: 'marketplace_credentials_sealed_size' })
  })
})

describe('marketplace_oauth_states', () => {
  it('has one attempt per state hash and validates its fields', async () => {
    await state()
    await expectDbError(state(), { code: PG.unique, constraint: 'marketplace_oauth_states_hash_unique' })
    await expectDbError(state({ stateHash: 'b'.repeat(63) + 'Z' }), { code: PG.check, constraint: 'marketplace_oauth_states_hash_format' })
    await expectDbError(state({ stateHash: 'c'.repeat(64), providerKey: 'Bad Key' }), { code: PG.check, constraint: 'marketplace_oauth_states_provider_key_format' })
    await expectDbError(state({ stateHash: 'd'.repeat(64), environment: 'staging' }), { code: PG.check, constraint: 'marketplace_oauth_states_environment_valid' })
    await expectDbError(state({ stateHash: 'e'.repeat(64), expiresAt: new Date(Date.now() - 1000) }), { code: PG.check, constraint: 'marketplace_oauth_states_expiry_after_creation' })
  })
})
