// Mutation-testing additions (task C10): payload safety rules, parse messages and test-aid switches of the job catalogue.
import { describe, expect, it } from 'vitest'
import { assertSafePayload, enabledTaskNames, isTaskName, JobError, MAX_PAYLOAD_BYTES, NonRetryableError, parsePayload, TASK_NAMES, testTasksEnabled } from '../src/jobs/index.ts'

const refusal = (fn: () => unknown): { code: string; message: string; name: string } => {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(JobError)
    const { code, message, name } = e as JobError
    return { code, message, name }
  }
  throw new Error('expected a JobError')
}
const unsafe = (payload: unknown) => refusal(() => assertSafePayload(payload))

describe('assertSafePayload', () => {
  it('needs a flat object', () => {
    for (const bad of [null, undefined, 'x', 5, [], [{ a: 1 }]]) expect(unsafe(bad)).toEqual({ code: 'invalid_payload', message: 'payload refused: must be a flat object', name: 'JobError' })
    expect(() => assertSafePayload({})).not.toThrow()
  })
  it('allows up to 12 keys', () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]))
    expect(() => assertSafePayload(keys(12))).not.toThrow()
    expect(unsafe(keys(13))).toMatchObject({ message: 'payload refused: too many keys' })
  })
  it('keys are lower camelCase, 1 to 32 characters, and secret names are denied whatever the case', () => {
    for (const ok of ['a', 'imageId', 'a1B2', `a${'b'.repeat(31)}`]) expect(() => assertSafePayload({ [ok]: 1 })).not.toThrow()
    for (const bad of ['', 'A', '1a', 'a_b', 'a-b', 'a b', `a${'b'.repeat(32)}`]) {
      expect(unsafe({ [bad]: 1 })).toEqual({ code: 'invalid_payload', message: `payload refused: key "${bad.slice(0, 40)}" does not match the allowed pattern`, name: 'JobError' })
    }
    expect(unsafe({ a_very_long_key_name_that_is_far_beyond_the_forty_character_limit: 1 }).message).toBe(
      `payload refused: key "${'a_very_long_key_name_that_is_far_beyond_the_forty_character_limit'.slice(0, 40)}" does not match the allowed pattern`,
    )
    for (const secret of ['password', 'token', 'accessToken', 'refreshToken', 'secret', 'apiKey', 'authorization', 'cookie', 'credential', 'privateKey']) {
      expect(unsafe({ [secret]: 'x' })).toMatchObject({ message: `payload refused: key "${secret}" is on the secret-key deny-list` })
    }
    for (const fine of ['imageId', 'fileId', 'telegramFileId', 'tokens', 'passwords', 'note']) expect(() => assertSafePayload({ [fine]: 'x' })).not.toThrow()
  })
  it('values are null, boolean, finite numbers or short plain strings', () => {
    expect(() => assertSafePayload({ a: null, b: true, c: false, d: 0, e: -1.5, f: '' })).not.toThrow()
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(unsafe({ n: bad })).toMatchObject({ message: 'payload refused: key "n" is not a finite number' })
    for (const bad of [undefined, {}, [], () => 1, 1n, Symbol('s')]) {
      expect(unsafe({ v: bad })).toMatchObject({ message: 'payload refused: key "v" must be a string, number, boolean or null' })
    }
    expect(() => assertSafePayload({ s: 'x'.repeat(200).replace(/(.{10})/g, '$1 ') .slice(0, 200) })).not.toThrow()
    expect(unsafe({ s: `${'x '.repeat(100)}y` })).toMatchObject({ message: 'payload refused: key "s" is longer than 200 characters' })
  })
  it('refuses opaque runs of 60 or more characters but not 59', () => {
    expect(() => assertSafePayload({ s: 'a'.repeat(59) })).not.toThrow()
    expect(unsafe({ s: 'a'.repeat(60) })).toMatchObject({ message: 'payload refused: key "s" looks like opaque or encoded data' })
    expect(unsafe({ s: `see ${'Ab+/_=-0'.repeat(8)}` })).toMatchObject({ message: 'payload refused: key "s" looks like opaque or encoded data' })
    expect(() => assertSafePayload({ s: `${'a'.repeat(59)} ${'b'.repeat(59)}` })).not.toThrow()
  })
  it('limits the encoded size in bytes, not characters', () => {
    expect(MAX_PAYLOAD_BYTES).toBe(1024)
    const text = (n: number) => 'é '.repeat(n)
    const withSize = (target: number) => {
      const keys: Record<string, string> = {}
      let i = 0
      while (new TextEncoder().encode(JSON.stringify(keys)).length < target - 100) keys[`k${i++}`] = text(45).slice(0, 90)
      return keys
    }
    const big = withSize(1024)
    const size = new TextEncoder().encode(JSON.stringify(big)).length
    expect(size).toBeLessThanOrEqual(1024)
    const pad = (n: number) => ({ ...big, pad: 'p'.repeat(n) })
    const exact = pad(1024 - new TextEncoder().encode(JSON.stringify(pad(0))).length)
    expect(new TextEncoder().encode(JSON.stringify(exact)).length).toBe(1024)
    expect(() => assertSafePayload(exact)).not.toThrow()
    const over = pad(1024 - new TextEncoder().encode(JSON.stringify(pad(0))).length + 1)
    expect(unsafe(over)).toMatchObject({ message: 'payload refused: larger than 1024 bytes' })
  })
})

describe('parsePayload and the task switches', () => {
  it('refuses an unknown task and names schema problems by path and code only', () => {
    expect(refusal(() => parsePayload('nope' as never, {}))).toEqual({ code: 'unknown_task', message: 'unknown task "nope"', name: 'JobError' })
    expect(refusal(() => parsePayload('x'.repeat(80) as never, {})).message).toBe(`unknown task "${'x'.repeat(60)}"`)
    expect(refusal(() => parsePayload('system.ping', { note: 5 }))).toEqual({ code: 'invalid_payload', message: 'payload for system.ping refused: note: invalid_type', name: 'JobError' })
    expect(refusal(() => parsePayload('system.ping', { extra: 'secret-ish' })).message).toBe('payload for system.ping refused: (root): unrecognized_keys')
    expect(refusal(() => parsePayload('system.ping', { note: 'x '.repeat(51) })).message).toBe('payload for system.ping refused: note: too_big')
    expect(refusal(() => parsePayload('telegram.finalise_submission', { workspaceId: 5, submissionId: 6 })).message).toBe('payload for telegram.finalise_submission refused: workspaceId: invalid_type, submissionId: invalid_type')
    expect(refusal(() => parsePayload('system.ping', [] as never)).message).toBe('payload refused: must be a flat object')
    expect(parsePayload('system.ping', { note: 'hello' })).toEqual({ note: 'hello' })
  })
  it('knows its task names and only exactly those', () => {
    expect(isTaskName('system.ping')).toBe(true)
    for (const bad of ['', 'toString', 'constructor', '__proto__', 'system.ping ', 'SYSTEM.PING']) expect(isTaskName(bad)).toBe(false)
    expect(TASK_NAMES).toContain('system.ping')
  })
  it('enables the test aids only for WORKER_ENABLE_TEST_TASKS=1', () => {
    expect(testTasksEnabled({ WORKER_ENABLE_TEST_TASKS: '1' })).toBe(true)
    for (const v of [undefined, '', '0', 'true', 'yes', '11']) expect(testTasksEnabled({ WORKER_ENABLE_TEST_TASKS: v })).toBe(false)
    const off = enabledTaskNames({})
    const on = enabledTaskNames({ WORKER_ENABLE_TEST_TASKS: '1' })
    expect(off).not.toContain('system.sleep')
    expect(off).not.toContain('system.fail_n_times')
    expect(on).toEqual(expect.arrayContaining(['system.sleep', 'system.fail_n_times', 'system.ping']))
    expect(on).toHaveLength(TASK_NAMES.length)
    expect(off).toContain('system.ping')
  })
  it('NonRetryableError has its name', () => {
    const e = new NonRetryableError('why')
    expect([e.name, e.message]).toEqual(['NonRetryableError', 'why'])
    expect(e).toBeInstanceOf(Error)
  })
})
