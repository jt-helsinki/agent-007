import { describe, expect, it } from 'vitest'
import {
  albumKey, DEFAULT_CAPTURE_TIMINGS, decideCompletion, finalisationKey, latePartPolicy, nextQuietUntil, normaliseCaptureTimings,
  SUBMISSION_STATES, submissionKindOf, transitionSubmission, windowFor, type SubmissionEvent, type SubmissionState,
} from '../src/index.ts'

const EVENTS: SubmissionEvent[] = ['finalise_requested', 'product_created', 'finalise_failed', 'cancel']

describe('submission state machine', () => {
  const legal: [SubmissionState, SubmissionEvent, SubmissionState][] = [
    ['collecting', 'finalise_requested', 'finalised'],
    ['collecting', 'cancel', 'discarded'],
    ['finalised', 'product_created', 'product_created'],
    ['finalised', 'finalise_failed', 'failed'],
    ['failed', 'finalise_requested', 'finalised'],
    ['failed', 'cancel', 'discarded'],
  ]
  it.each(legal)('%s + %s -> %s', (from, event, to) => {
    expect(transitionSubmission(from, event)).toEqual({ ok: true, state: to })
  })
  it('refuses every other pair with a typed error (total over states x events)', () => {
    let refused = 0
    for (const from of SUBMISSION_STATES) {
      for (const event of EVENTS) {
        if (legal.some(([f, e]) => f === from && e === event)) continue
        expect(transitionSubmission(from, event)).toEqual({ ok: false, code: 'illegal_transition', from, event })
        refused++
      }
    }
    expect(refused).toBe(SUBMISSION_STATES.length * EVENTS.length - legal.length)
  })
  it('terminal states take no event', () => {
    for (const s of ['product_created', 'discarded'] as const) for (const e of EVENTS) expect(transitionSubmission(s, e).ok).toBe(false)
  })
  it('collecting cannot reach failed in one step: it needs finalise_requested, then finalise_failed', () => {
    expect(transitionSubmission('collecting', 'finalise_failed').ok).toBe(false)
    const first = transitionSubmission('collecting', 'finalise_requested')
    expect(first).toEqual({ ok: true, state: 'finalised' })
    expect(transitionSubmission((first as { state: SubmissionState }).state, 'finalise_failed')).toEqual({ ok: true, state: 'failed' })
  })
})

describe('keys', () => {
  it('album key carries chat and media group, null without a group', () => {
    expect(albumKey({ chatId: 123n, mediaGroupId: '1357' })).toBe('album:123:1357')
    expect(albumKey({ chatId: -100123n, mediaGroupId: '1357' })).toBe('album:-100123:1357')
    expect(albumKey({ chatId: 1n, mediaGroupId: null })).toBeNull()
    expect(albumKey({ chatId: 1n, mediaGroupId: '' })).toBeNull()
  })
  it('the same media group id in two chats is two albums', () => {
    expect(albumKey({ chatId: 1n, mediaGroupId: 'g' })).not.toBe(albumKey({ chatId: 2n, mediaGroupId: 'g' }))
  })
  it('rejects malformed ids', () => {
    expect(() => albumKey({ chatId: 'abc', mediaGroupId: 'g' })).toThrow(RangeError)
    expect(() => albumKey({ chatId: 1n, mediaGroupId: 'a b' })).toThrow(RangeError)
  })
  it('finalisation key: album-derived, else submission-derived', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
    expect(finalisationKey({ submissionId: id, chatId: 5n, mediaGroupId: 'g1' })).toBe('tg:album:5:g1')
    expect(finalisationKey({ submissionId: id, chatId: 5n })).toBe(`tg:submission:${id}`)
    expect(() => finalisationKey({ submissionId: 'nope', chatId: 5n })).toThrow(RangeError)
  })
})

describe('completion timer', () => {
  const T = 1_000_000
  it('nextQuietUntil extends and never shortens (out-of-order and late parts)', () => {
    const w = 4_000
    expect(nextQuietUntil(null, T, w)).toBe(T + w)
    expect(nextQuietUntil(T + w, T + 1_000, w)).toBe(T + 5_000) // newer part pushes it out
    expect(nextQuietUntil(T + 9_000, T, w)).toBe(T + 9_000)     // an older part (out of order) cannot pull it in
  })
  it.each([
    ['not due yet', { quietUntilMs: T + 100, nowMs: T }, { action: 'wait', runAtMs: T + 100 }],
    ['exactly due', { quietUntilMs: T, nowMs: T }, { action: 'finalise_now' }],
    ['overdue (restart after downtime)', { quietUntilMs: T, nowMs: T + 3_600_000 }, { action: 'finalise_now' }],
    ['/done before the timer', { quietUntilMs: T + 100_000, nowMs: T, done: true }, { action: 'finalise_now' }],
    ['one millisecond before due waits', { quietUntilMs: T, nowMs: T - 1 }, { action: 'wait', runAtMs: T }],
    ['no timer waits for an explicit /done', { quietUntilMs: null, nowMs: T }, { action: 'wait', runAtMs: Number.POSITIVE_INFINITY }],
    ['no timer, /done', { quietUntilMs: null, nowMs: T, done: true }, { action: 'finalise_now' }],
  ] as const)('%s', (_n, input, expected) => {
    expect(decideCompletion(input)).toEqual(expected)
  })
  it('windows per kind and lenient settings', () => {
    expect(windowFor('album', DEFAULT_CAPTURE_TIMINGS)).toBe(4_000)
    expect(windowFor('single', DEFAULT_CAPTURE_TIMINGS)).toBe(4_000)
    expect(windowFor('session', DEFAULT_CAPTURE_TIMINGS)).toBe(300_000)
    expect(normaliseCaptureTimings(undefined)).toEqual(DEFAULT_CAPTURE_TIMINGS)
    expect(normaliseCaptureTimings({ quietMs: 5, sessionMs: 'x', titleReplyMs: 1, lateCommandMs: 1e12 })).toEqual({ quietMs: 1_000, sessionMs: 300_000, titleReplyMs: 10_000, lateCommandMs: 86_400_000 })
    expect(DEFAULT_CAPTURE_TIMINGS).toMatchObject({ titleReplyMs: 1_800_000, lateCommandMs: 600_000 })
    expect(normaliseCaptureTimings({ quietMs: 99_999_999 }).quietMs).toBe(600_000)
    expect(normaliseCaptureTimings({ quietMs: 3_000.4, sessionMs: 10_000 })).toMatchObject({ quietMs: 3_000, sessionMs: 10_000 })
  })
})

describe('late arrival policy', () => {
  const base = { status: 'UNLISTED', reviewStatus: 'draft', archived: false }
  const products = {
    none: null,
    'UNLISTED draft': base,
    'UNLISTED needs_review': { ...base, reviewStatus: 'needs_review' },
    'UNLISTED approved': { ...base, reviewStatus: 'approved' },
    LISTED: { ...base, status: 'LISTED' },
    SOLD: { ...base, status: 'SOLD' },
    archived: { ...base, archived: true },
  } as const
  it('answers every (state x product) pair: only an UNLISTED, unarchived, unapproved product takes a late part by itself', () => {
    for (const state of SUBMISSION_STATES) {
      for (const [name, product] of Object.entries(products)) {
        const expected =
          state === 'discarded' ? 'ignore'
          : state !== 'product_created' ? 'accept'
          : name === 'UNLISTED draft' || name === 'UNLISTED needs_review' ? 'attach_pending'
          : 'needs_confirmation'
        expect(latePartPolicy(state, product), `${state} with ${name}`).toBe(expected)
      }
    }
  })
})

describe('submissionKindOf (C07: derived, never stored)', () => {
  const cases: [string, { mediaGroupId: string | null; productId: string | null; finalisationKey: string | null }, string][] = [
    ['album', { mediaGroupId: 'g', productId: null, finalisationKey: null }, 'album'],
    ['album beats a key', { mediaGroupId: 'g', productId: null, finalisationKey: 'tg:album:1:g' }, 'album'],
    ['lone photo (no product, no key)', { mediaGroupId: null, productId: null, finalisationKey: null }, 'single'],
    ['/add session (names a product)', { mediaGroupId: null, productId: 'p', finalisationKey: null }, 'session'],
    ['/new capture session (key set at open)', { mediaGroupId: null, productId: null, finalisationKey: 'tg:submission:x' }, 'session'],
  ]
  it.each(cases)('%s', (_n, row, kind) => expect(submissionKindOf(row)).toBe(kind))
  it('a session uses the long window, a lone photo the quiet one', () => {
    expect(windowFor(submissionKindOf(cases[4]![1]), DEFAULT_CAPTURE_TIMINGS)).toBe(300_000)
    expect(windowFor(submissionKindOf(cases[2]![1]), DEFAULT_CAPTURE_TIMINGS)).toBe(4_000)
  })
})
