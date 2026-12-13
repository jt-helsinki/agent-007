// Catalogue entries of the media pipeline (task C03): strict payloads of ids and small scalars, nothing else.
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { JobError, MAX_PAYLOAD_BYTES, parsePayload, TASKS, type TaskName } from '../src/index.ts'

const ws = randomUUID()
const samples: Partial<Record<TaskName, unknown>> = {
  'media.download_file': { workspaceId: ws, fileRowId: randomUUID() },
  'media.derive_image': { workspaceId: ws, imageId: randomUUID() },
  'storage.sweep_tmp': {},
  'storage.report_orphans': { olderThanMs: 7 * 24 * 3_600_000 },
  'storage.delete_orphans': { olderThanMs: 7 * 24 * 3_600_000 },
}

describe('media and storage task payloads', () => {
  it('accept their sample, refuse an unknown key, and stay within the payload size rule', () => {
    for (const [name, sample] of Object.entries(samples) as Array<[TaskName, object]>) {
      expect(() => parsePayload(name, sample)).not.toThrow()
      expect(() => parsePayload(name, { ...sample, extra: 1 })).toThrow(JobError)
      expect(JSON.stringify(sample).length).toBeLessThan(MAX_PAYLOAD_BYTES)
      expect(TASKS[name].maxAttempts).toBeGreaterThanOrEqual(1)
    }
  })

  it('require ids: a missing, malformed or non-uuid id is refused (the bytes never travel through the queue)', () => {
    expect(() => parsePayload('media.download_file', { workspaceId: ws })).toThrow(JobError)
    expect(() => parsePayload('media.download_file', { workspaceId: ws, fileRowId: 'AgACAgQAAxkBAAI-telegram-file-id' })).toThrow(JobError)
    expect(() => parsePayload('media.derive_image', { workspaceId: 'x', imageId: randomUUID() })).toThrow(JobError)
  })

  it('the orphan report needs an age of at least one hour: no age, a tiny age, zero and a non-number are refused', () => {
    for (const bad of [{}, { olderThanMs: 0 }, { olderThanMs: 1000 }, { olderThanMs: '86400000' }, { olderThanMs: -5 }]) {
      expect(() => parsePayload('storage.report_orphans', bad)).toThrow(JobError)
    }
  })
})
