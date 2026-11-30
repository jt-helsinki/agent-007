// Mutation-testing additions (task C10): the Telegram offset, skipped ring and notification seed rows.
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  persistTelegramUpdate, readTelegramOffset, readTelegramOffsetState, readTelegramSkipped, resetTelegramOffset, seedTelegramNotificationSettings, TELEGRAM_OFFSET_KEY, TELEGRAM_SKIPPED_KEY,
  TELEGRAM_SKIPPED_MAX, TELEGRAM_STATUS_KEY, writeTelegramStatus,
} from '../src/telegram-offset.ts'
import { NOTIFICATION_SETTINGS_KEY } from '../src/notifications.ts'
import { truncateAllPublicTables } from '../src/testing.ts'
import { newWorkspace, openDb } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(() => truncateAllPublicTables(pool))
const put = (workspaceId: string, key: string, value: unknown) => pool.query(`insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [workspaceId, key, JSON.stringify(value)])
const get = async (workspaceId: string, key: string) => (await pool.query('select value, version from settings where workspace_id = $1 and key = $2', [workspaceId, key])).rows[0]

describe('reading the offset', () => {
  it('starts at zero and ignores a row written for another bot or in a bad shape', async () => {
    const ws = await newWorkspace(db)
    expect(await readTelegramOffsetState(db, ws.id, '123')).toEqual({ next: 0, lastAcceptedAt: null })
    expect(await readTelegramOffset(db, ws.id, '123')).toBe(0)
    await put(ws.id, TELEGRAM_OFFSET_KEY, { next: 50, botId: '999', lastAcceptedAt: '2026-01-01T00:00:00.000Z' })
    expect(await readTelegramOffsetState(db, ws.id, '123')).toEqual({ next: 0, lastAcceptedAt: null })
    for (const value of ['text', 5, null, [], true]) {
      await put(ws.id, TELEGRAM_OFFSET_KEY, value)
      expect(await readTelegramOffsetState(db, ws.id, '123'), JSON.stringify(value)).toEqual({ next: 0, lastAcceptedAt: null })
    }
  })
  it('reads next only from a non-negative safe integer and the time only from a valid date string', async () => {
    const ws = await newWorkspace(db)
    const state = async (value: object) => {
      await put(ws.id, TELEGRAM_OFFSET_KEY, { botId: '123', ...value })
      return readTelegramOffsetState(db, ws.id, '123')
    }
    expect(await state({ next: 7, lastAcceptedAt: '2026-03-04T05:06:07.000Z' })).toEqual({ next: 7, lastAcceptedAt: new Date('2026-03-04T05:06:07.000Z') })
    expect((await state({ next: 0 })).next).toBe(0)
    for (const bad of [-1, 1.5, '5', null, 2 ** 60]) expect((await state({ next: bad })).next).toBe(0)
    expect((await state({ next: Number.MAX_SAFE_INTEGER })).next).toBe(Number.MAX_SAFE_INTEGER)
    for (const bad of ['nope', 5, null, '', {}]) expect((await state({ next: 3, lastAcceptedAt: bad })).lastAcceptedAt).toBeNull()
    expect((await state({ next: 3, lastAcceptedAt: '2026-03-04T05:06:07.000Z' })).next).toBe(3)
  })
})

describe('persistTelegramUpdate', () => {
  it('applies the update, advances the offset to the next id and records the time, all in one transaction', async () => {
    const ws = await newWorkspace(db)
    const now = new Date('2026-05-06T07:08:09.000Z')
    const out = await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 41, now }, async () => 'done')
    expect(out).toEqual({ applied: true, result: 'done' })
    expect(await readTelegramOffsetState(db, ws.id, '123')).toEqual({ next: 42, lastAcceptedAt: now })
    expect(await get(ws.id, TELEGRAM_OFFSET_KEY)).toMatchObject({ value: { next: 42, botId: '123', lastAcceptedAt: now.toISOString() }, version: 1 })
    await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 42 }, async () => 'two')
    expect((await get(ws.id, TELEGRAM_OFFSET_KEY)).version).toBe(2)
    expect(await readTelegramOffset(db, ws.id, '123')).toBe(43)
  })
  it('skips an update below the offset without calling apply, but takes the offset itself and later ones', async () => {
    const ws = await newWorkspace(db)
    await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 9 }, async () => 1)
    let calls = 0
    const apply = async () => ++calls
    expect(await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 8 }, apply)).toEqual({ applied: false })
    expect(calls).toBe(0)
    expect(await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 10 }, apply)).toEqual({ applied: true, result: 1 })
    expect(await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 10 }, apply)).toEqual({ applied: false }) // 10 is below the new offset 11
    expect(await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 11 }, apply)).toEqual({ applied: true, result: 2 }) // equal to the offset applies
    expect(await readTelegramOffset(db, ws.id, '123')).toBe(12)
  })
  it('rolls everything back when apply throws', async () => {
    const ws = await newWorkspace(db)
    await expect(persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 5 }, async () => { throw new Error('boom') }, { ring: () => 'x' })).rejects.toThrow('boom')
    expect(await readTelegramOffset(db, ws.id, '123')).toBe(0)
    expect(await readTelegramSkipped(db, ws.id)).toEqual([])
  })
  it('keeps a ring of the last skipped updates, written with the offset, only when a code is returned', async () => {
    const ws = await newWorkspace(db)
    const at = new Date('2026-05-06T07:08:09.000Z')
    await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 1, now: at }, async () => 'ok', { ring: () => null })
    expect(await readTelegramSkipped(db, ws.id)).toEqual([])
    for (let i = 2; i < 2 + TELEGRAM_SKIPPED_MAX + 3; i++) {
      await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: i, now: at }, async () => i, { ring: (r) => `code${r}` })
    }
    const ring = await readTelegramSkipped(db, ws.id)
    expect(ring).toHaveLength(TELEGRAM_SKIPPED_MAX)
    expect(ring[0]).toEqual({ updateId: 5, code: 'code5', at: at.toISOString() })
    expect(ring.at(-1)).toEqual({ updateId: 24, code: 'code24', at: at.toISOString() })
    expect(TELEGRAM_SKIPPED_MAX).toBe(20)
    expect(await get(ws.id, TELEGRAM_SKIPPED_KEY)).toMatchObject({ value: { items: ring } })
  })
  it('passes the transaction to apply, so its writes commit with the offset', async () => {
    const ws = await newWorkspace(db)
    await persistTelegramUpdate(db, { workspaceId: ws.id, botId: '123', updateId: 3 }, async (tx) => {
      await tx.execute(sql`insert into settings (workspace_id, key, value) values (${ws.id}, 'marker', '{}'::jsonb)`)
    })
    expect(await get(ws.id, 'marker')).toBeTruthy()
  })
  it('the stored ring is read as empty when the value has no items array', async () => {
    const ws = await newWorkspace(db)
    for (const value of [{ items: 'x' }, {}, null, 'text']) {
      await put(ws.id, TELEGRAM_SKIPPED_KEY, value)
      expect(await readTelegramSkipped(db, ws.id)).toEqual([])
    }
  })
})

describe('reset, status and the notification seed', () => {
  it('resetTelegramOffset writes the given offset for the bot', async () => {
    const ws = await newWorkspace(db)
    const now = new Date('2026-01-02T03:04:05.000Z')
    await resetTelegramOffset(db, ws.id, '123', 7, now)
    expect(await readTelegramOffsetState(db, ws.id, '123')).toEqual({ next: 7, lastAcceptedAt: now })
    await resetTelegramOffset(db, ws.id, '123', 1)
    expect((await readTelegramOffsetState(db, ws.id, '123')).next).toBe(1)
    expect((await get(ws.id, TELEGRAM_OFFSET_KEY)).version).toBe(2)
  })
  it('writeTelegramStatus replaces the status row and bumps its version', async () => {
    const ws = await newWorkspace(db)
    await writeTelegramStatus(db, ws.id, { state: 'polling', n: 1 })
    await writeTelegramStatus(db, ws.id, { state: 'stopped', n: null })
    expect(await get(ws.id, TELEGRAM_STATUS_KEY)).toEqual({ value: { state: 'stopped', n: null }, version: 2 })
  })
  it('seeds the notification settings once and never overwrites an existing choice', async () => {
    const ws = await newWorkspace(db)
    expect(await seedTelegramNotificationSettings(db, ws.id, '555')).toBe(true)
    expect((await get(ws.id, NOTIFICATION_SETTINGS_KEY)).value).toEqual({ enabled: true, chatId: '555' })
    expect(await seedTelegramNotificationSettings(db, ws.id, '666')).toBe(false)
    expect((await get(ws.id, NOTIFICATION_SETTINGS_KEY)).value).toEqual({ enabled: true, chatId: '555' })
    await put(ws.id, NOTIFICATION_SETTINGS_KEY, { enabled: false, chatId: '1' })
    expect(await seedTelegramNotificationSettings(db, ws.id, '777')).toBe(false)
    expect((await get(ws.id, NOTIFICATION_SETTINGS_KEY)).value).toEqual({ enabled: false, chatId: '1' })
  })
})
