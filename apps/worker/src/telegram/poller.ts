// The Telegram long-polling service (task C01): an in-process service loop started and stopped with the worker (docs/worker.md, *Telegram poller*).
// DECISION (issue #30, I04 follow-up): an in-process service loop, not self-rescheduling poll jobs. A long poll cannot be a queue job
// (jobs are short, the shutdown bound is 20 s, a job per poll would flood the ledger), and the worker is already exactly one process
// (single-instance advisory lock), which is the "one active poller" Telegram requires (a second getUpdates consumer gets 409).
//
// Guarantees:
//  - PERSIST BEFORE ACKNOWLEDGE: each update and the stored offset (`settings` key `telegram.offset`) commit in ONE transaction
//    (`persistTelegramUpdate`); an error anywhere rolls both back and the update is delivered again (intake is idempotent). The offset sent
//    to Telegram is always READ FROM THE DATABASE, never computed from memory. Replies are sent only AFTER the commit, after the batch.
//  - POISON UPDATES CANNOT BLOCK THE QUEUE: a policy drop and an `ignored`/`rejected` outcome advance the offset; an update whose
//    persistence fails with a clearly DETERMINISTIC error (SQLSTATE 22/23) is skipped after MAX_ITEM_FAILURES; any other failure is treated
//    as transient (escalating backoff) and skipped only after `transientSkipAfterMs` (1 h). Every skip of an AUTHORISED sender's update is
//    recorded durably in the `telegram.skipped` ring (same transaction) and answered with one fixed notice.
//  - OVERSIZED ANSWERS: a getUpdates body over the cap (4 MiB) halves the page size and retries the same offset; at size 1 the offset is skipped.
//  - NO TIGHT LOOP: every failure path sleeps first. 401 keeps polling with a 5 to 15 minute jittered pause (alert once per state change).
//  - SHUTDOWN: `stop()` aborts the in-flight request and any sleep through one AbortSignal.
//  - PRIVACY: nothing logged or published contains an id, a name, a caption or a token: only fixed codes and counters.
import {
  persistTelegramUpdate, readTelegramOffsetState, recordIncomingMessage, resetTelegramOffset, seedTelegramNotificationSettings, workspaces, writeTelegramStatus,
  type Db, type IntakeResult,
} from '@marketplace/db'
import { NotificationDeferredError } from '../notifications/sender.ts'
import { BotApi, BotApiError, sleepUnlessAborted } from './api.ts'
import { createTelegramSender } from './real-sender.ts'
import { NOTICES, replyFor, type NoticeCode } from './replies.ts'
import { classifyUpdate, type Classified, type DropCode } from './updates.ts'

export type PollerTuning = {
  /** getUpdates `timeout` (seconds the server holds the request). */
  longPollSeconds: number
  /** Added to the long poll for the whole-request deadline. */
  requestSlackMs: number
  /** Page size of getUpdates: starts here, halves on an oversized answer (down to 1), doubles back after successes. */
  batchLimit: number
  /** Cap of one getUpdates body. */
  maxResponseBytes: number
  backoffBaseMs: number
  backoffMaxMs: number
  /** First wait after 409 Conflict (another poller or a webhook); doubles per consecutive conflict up to `conflictMaxMs`. */
  conflictDelayMs: number
  conflictMaxMs: number
  /** After this many consecutive conflicts the log line also hints at `deleteWebhook`. */
  conflictHintAfter: number
  /** 401: pause between attempts, uniformly between min and max. */
  unauthorizedMinMs: number
  unauthorizedMaxMs: number
  noWorkspaceDelayMs: number
  /** Deterministic persistence failures of the SAME update before it is skipped. */
  maxItemFailures: number
  /** An update that keeps failing with transient errors this long is skipped. */
  transientSkipAfterMs: number
  dropLogIntervalMs: number
  /** An answer that made no progress (empty, faster than this; or a non-empty batch nothing of which was applied) is followed by this pause: no hot loop. */
  minEmptyPollMs: number
  /** Offsets older than this are not trusted: getUpdates is called WITHOUT an offset and an id restart is detected. */
  staleOffsetMs: number
  statusIntervalMs: number
  /** Gap between two replies to the same chat, and the per-chat limit of the notices for unprocessable messages. */
  replyGapMs: number
  noticeIntervalMs: number
  maxRepliesPerBatch: number
  /** Test seams. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  random: () => number
  now: () => number
}
export const DEFAULT_POLLER_TUNING: PollerTuning = {
  longPollSeconds: 25,
  requestSlackMs: 10_000,
  batchLimit: 20,
  maxResponseBytes: 4 * 1024 * 1024,
  backoffBaseMs: 1000,
  backoffMaxMs: 60_000,
  conflictDelayMs: 10_000,
  conflictMaxMs: 120_000,
  conflictHintAfter: 5,
  unauthorizedMinMs: 5 * 60_000,
  unauthorizedMaxMs: 15 * 60_000,
  noWorkspaceDelayMs: 5000,
  maxItemFailures: 3,
  transientSkipAfterMs: 60 * 60_000,
  dropLogIntervalMs: 60_000,
  minEmptyPollMs: 250,
  staleOffsetMs: 5 * 24 * 60 * 60_000,
  statusIntervalMs: 60_000,
  replyGapMs: 1000,
  noticeIntervalMs: 60_000,
  maxRepliesPerBatch: 5,
  sleep: sleepUnlessAborted,
  random: Math.random,
  now: Date.now,
}

export type PollerDeps = {
  db: Db
  api: BotApi
  botId: string
  allowedUserIds: readonly bigint[]
  log: (line: string) => void
  /** Called when Telegram rejects the token (once per transition into the unauthorized state). */
  onUnauthorized?: () => void
  tuning?: Partial<PollerTuning>
  /** Test seam: replaces `recordIncomingMessage` (failure injection). */
  record?: typeof recordIncomingMessage
}

export type PollerStats = {
  state: 'starting' | 'polling' | 'waiting_for_workspace' | 'backing_off' | 'stopped' | 'unauthorized'
  /** Updates applied (persisted and acknowledged). */
  accepted: number
  dropped: Partial<Record<DropCode, number>>
  skippedAfterErrors: number
  /** Stale (already acknowledged) updates seen again: a replay, or a second poller. */
  stale: number
  /** Delays slept after failures (ms), most recent last (tests assert no tight loop). */
  backoffs: number[]
  /** Page size in use. */
  limit: number
}

export type RunningPoller = { stop(): Promise<void>; readonly stats: PollerStats; readonly done: Promise<void> }

type Reply = { chatId: bigint; text: string; notice: boolean }
type Failure = { count: number; firstAt: number }

/** `deterministic`: the same input will fail the same way (SQLSTATE class 22 data exception, 23 integrity). Everything else, including errors without a code, is `transient`. */
export function classifyDbError(error: unknown): 'deterministic' | 'transient' {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++, e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return /^(22|23)/.test(code) ? 'deterministic' : 'transient'
  }
  return 'transient'
}

export function startTelegramPoller(deps: PollerDeps): RunningPoller {
  const tuning: PollerTuning = { ...DEFAULT_POLLER_TUNING, ...deps.tuning }
  const record = deps.record ?? recordIncomingMessage
  const allowed = new Set(deps.allowedUserIds)
  const abort = new AbortController()
  const { signal } = abort
  const stats: PollerStats = { state: 'starting', accepted: 0, dropped: {}, skippedAfterErrors: 0, stale: 0, backoffs: [], limit: tuning.batchLimit }
  const replySender = createTelegramSender(deps.api, { signal, onUnauthorized: deps.onUnauthorized })
  const failures = new Map<number, Failure>()
  const dropLog = new Map<string, { since: number; pending: number }>()
  const lastReplyAt = new Map<string, number>()
  const lastNoticeAt = new Map<string, number>()
  let workspaceId: string | null = null
  let seeded = false
  let lastErrorCode: string | null = null
  let lastPollAt: string | null = null
  let published: { state: string; at: number } | null = null
  let skippedTotal = 0
  let droppedTotal = 0

  const fixedLog = (key: string, line: string) => {
    const entry = dropLog.get(key) ?? { since: Number.NEGATIVE_INFINITY, pending: 0 }
    entry.pending++
    if (tuning.now() - entry.since >= tuning.dropLogIntervalMs) {
      deps.log(`${line} (${entry.pending}x)`)
      entry.since = tuning.now()
      entry.pending = 0
    }
    dropLog.set(key, entry)
  }
  const noteDrop = (code: DropCode) => {
    stats.dropped[code] = (stats.dropped[code] ?? 0) + 1
    droppedTotal++
    fixedLog(code, `telegram: update(s) dropped by policy (${code})`)
  }

  /** Publishes `telegram.status` (a whitelisted object: no id, token or text), on a state change and at most once per interval. Best effort. */
  const publish = async (force = false): Promise<void> => {
    if (!workspaceId) return
    const state = stats.state === 'polling' ? 'running' : stats.state === 'backing_off' ? 'backoff' : stats.state === 'unauthorized' ? 'unauthorized' : stats.state === 'stopped' ? 'stopped' : null
    if (!state) return
    const now = tuning.now()
    if (!force && published && published.state === state && now - published.at < tuning.statusIntervalMs) return
    published = { state, at: now }
    await writeTelegramStatus(deps.db, workspaceId, {
      state, lastPollAt, lastErrorCode, updatedAt: new Date(now).toISOString(), accepted: stats.accepted, dropped: droppedTotal, skipped: skippedTotal, stale: stats.stale, allowlist: allowed.size,
    }).catch(() => undefined)
  }

  const setState = (state: PollerStats['state']) => {
    stats.state = state
  }

  const backoff = async (count: number, kind: 'exponential' | 'conflict' | 'fixed' | 'unauthorized', fixedMs = 0): Promise<void> => {
    let ms: number
    if (kind === 'fixed') ms = fixedMs
    else if (kind === 'unauthorized') ms = tuning.unauthorizedMinMs + tuning.random() * (tuning.unauthorizedMaxMs - tuning.unauthorizedMinMs)
    else if (kind === 'conflict') ms = Math.min(tuning.conflictMaxMs, tuning.conflictDelayMs * 2 ** Math.min(count - 1, 10)) * (0.5 + tuning.random() / 2)
    else {
      const ceiling = Math.min(tuning.backoffMaxMs, tuning.backoffBaseMs * 2 ** Math.min(count, 16))
      ms = ceiling / 2 + (tuning.random() * ceiling) / 2 // equal jitter: never below half the ceiling, so never a tight loop
    }
    ms = Math.max(1, Math.round(ms))
    stats.backoffs.push(ms)
    if (stats.backoffs.length > 50) stats.backoffs.shift()
    if (stats.state !== 'unauthorized') setState('backing_off')
    await publish()
    await tuning.sleep(ms, signal)
  }

  const findWorkspace = async (): Promise<string | null> => {
    const [row] = await deps.db.select({ id: workspaces.id }).from(workspaces).limit(1)
    return row?.id ?? null
  }

  // ------------------------------------------------------------------------------------------------------------------ replies
  const queueNotice = (replies: Reply[], chatId: bigint, code: NoticeCode) => {
    const key = String(chatId)
    const last = lastNoticeAt.get(key)
    if (last !== undefined && tuning.now() - last < tuning.noticeIntervalMs) return // one notice per chat per interval
    lastNoticeAt.set(key, tuning.now())
    replies.push({ chatId, text: NOTICES[code], notice: true })
  }

  /** Sends the queued replies AFTER the batch (and after every commit): per-chat gap, honours a 429's retry_after, never throws, never blocks long. */
  const flushReplies = async (replies: Reply[]): Promise<void> => {
    const batch = replies.splice(0)
    if (batch.length > tuning.maxRepliesPerBatch) deps.log('telegram: replies over the batch limit were dropped (replies_dropped)')
    for (const reply of batch.slice(0, tuning.maxRepliesPerBatch)) {
      if (signal.aborted) return
      const key = String(reply.chatId)
      const wait = (lastReplyAt.get(key) ?? Number.NEGATIVE_INFINITY) + tuning.replyGapMs - tuning.now()
      if (wait > 0) await tuning.sleep(wait, signal)
      for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
        try {
          lastReplyAt.set(key, tuning.now())
          await replySender.send(key, reply.text, { parseMode: 'HTML' })
          break
        } catch (error) {
          if (error instanceof NotificationDeferredError && attempt === 0) {
            await tuning.sleep(Math.min(error.retryAfterMs, 30_000), signal) // the chat's rate limit: wait, then one more try
            continue
          }
          deps.log('telegram: reply could not be sent (reply_failed)')
          break
        }
      }
    }
  }

  const noticeCodeOf = (decision: Classified): NoticeCode | null => {
    if (decision.kind !== 'drop' || !decision.authorised) return null
    return decision.code === 'forwarded' || decision.code === 'unsupported_document' || decision.code === 'unsupported_content' || decision.code === 'unsupported_video' || decision.code === 'video_too_large' ? decision.code : decision.code === 'malformed' ? 'skipped' : null
  }

  // ------------------------------------------------------------------------------------------------------------------ one update
  /** Persists one raw update and advances the offset. Returns whether it made progress. Throws on a failure the loop must back off from. */
  const handle = async (raw: unknown, ws: string, botUsername: string | undefined, replies: Reply[]): Promise<boolean> => {
    const decision = classifyUpdate(raw, allowed)
    if (decision.updateId === null) {
      noteDrop('malformed') // no usable id: it cannot be acknowledged
      return false
    }
    const updateId = decision.updateId
    const notice = noticeCodeOf(decision)
    let seededNow = false
    const ringDrop = notice ? (decision.kind === 'drop' ? decision.code : null) : null
    try {
      const outcome = await persistTelegramUpdate(
        deps.db,
        { workspaceId: ws, botId: deps.botId, updateId, now: new Date(tuning.now()) },
        async (tx) => {
          if (decision.kind !== 'accept') return null
          // `notifications.telegram` is seeded from the chat of the FIRST ACCEPTED message (a private chat id is the sender id), in the
          // same transaction, so it exists before any job the message enqueues can run. Only when the key is missing; never overwritten.
          if (!seeded) seededNow = await seedTelegramNotificationSettings(tx, ws, String(decision.message.chatId))
          const result = await record(tx, { ...decision.message, workspaceId: ws, botUsername })
          return result
        },
        { ring: (result) => ringDrop ?? (result && result.outcome === 'rejected' ? 'rejected' : null) },
      )
      failures.delete(updateId)
      if (outcome.applied && decision.kind === 'accept') {
        seeded = true // only after the commit: a rolled-back first message must seed again with the retry
        if (seededNow) deps.log('telegram: notifications.telegram created for the first accepted chat (notifications go to that chat only)')
      }
      if (!outcome.applied) {
        stats.stale++
        fixedLog('stale', 'telegram: an already acknowledged update was delivered again (stale_update)')
        return false
      }
      if (decision.kind === 'drop') {
        noteDrop(decision.code)
        if (notice) {
          skippedTotal++
          queueNotice(replies, decision.chatId!, notice)
        }
        return true
      }
      stats.accepted++
      const result = outcome.result as IntakeResult | null
      if (result?.outcome === 'rejected') {
        skippedTotal++
        queueNotice(replies, decision.message.chatId, 'rejected')
      } else if (result) {
        const text = replyFor(result)
        if (text) replies.push({ chatId: decision.message.chatId, text, notice: false })
      }
      return true
    } catch (error) {
      if (signal.aborted) throw error
      const now = tuning.now()
      const kind = classifyDbError(error)
      const entry = failures.get(updateId) ?? { count: 0, firstAt: now }
      entry.count++
      failures.set(updateId, entry)
      const exhausted = kind === 'deterministic' ? entry.count >= tuning.maxItemFailures : now - entry.firstAt >= tuning.transientSkipAfterMs
      if (!exhausted) throw error
      await persistTelegramUpdate(deps.db, { workspaceId: ws, botId: deps.botId, updateId }, async () => null, { ring: () => (decision.kind === 'accept' || decision.authorised ? 'skipped_after_errors' : null) })
      failures.delete(updateId)
      stats.skippedAfterErrors++
      skippedTotal++
      deps.log('telegram: update skipped after repeated persistence errors (update_skipped_after_errors)')
      const chatId = decision.kind === 'accept' ? decision.message.chatId : decision.authorised ? decision.chatId : undefined
      if (chatId !== undefined) queueNotice(replies, chatId, 'skipped')
      return true
    }
  }

  /** The oversized single answer: acknowledge the offset itself as a poison update (its id cannot be read, so the stored offset stands in for it). */
  const skipUnreadable = async (ws: string, next: number): Promise<void> => {
    await persistTelegramUpdate(deps.db, { workspaceId: ws, botId: deps.botId, updateId: next, now: new Date(tuning.now()) }, async () => null, { ring: () => 'response_too_large' })
    stats.skippedAfterErrors++
    skippedTotal++
    deps.log('telegram: an oversized update was skipped (response_too_large)')
  }

  const idOf = (raw: unknown): number | null => {
    const id = (raw as { update_id?: unknown } | null)?.update_id
    return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? id : null
  }

  // ------------------------------------------------------------------------------------------------------------------ the loop
  const loop = async (): Promise<void> => {
    let fetchFailures = 0
    let handleFailures = 0
    let conflicts = 0
    let botUsername: string | undefined
    let identified = false
    let announcedWaiting = false
    let unauthorizedAlerted = false
    while (!signal.aborted) {
      try {
        workspaceId = await findWorkspace()
        if (!workspaceId) {
          if (!announcedWaiting) deps.log('telegram: waiting for the owner to be set up before polling (no workspace yet)')
          announcedWaiting = true
          setState('waiting_for_workspace')
          await tuning.sleep(tuning.noWorkspaceDelayMs, signal)
          continue
        }
        if (!identified) {
          // getMe validates the token early and gives the bot's username (to ignore `/done@otherbot`); a transient failure is not fatal.
          try {
            const me = await deps.api.call<{ username?: unknown }>('getMe', {}, { signal, timeoutMs: 15_000 })
            if (typeof me?.username === 'string') botUsername = me.username
            identified = true
          } catch (error) {
            if (error instanceof BotApiError && error.code === 'unauthorized') throw error
            if (signal.aborted) break
          }
        }
        const offsetState = await readTelegramOffsetState(deps.db, workspaceId, deps.botId)
        const stale = offsetState.next > 0 && offsetState.lastAcceptedAt !== null && tuning.now() - offsetState.lastAcceptedAt.getTime() > tuning.staleOffsetMs
        setState('polling')
        const startedAt = tuning.now()
        let updates: unknown
        try {
          updates = await deps.api.call<unknown>(
            'getUpdates',
            // A stale offset is not trusted: Telegram may have restarted its ids, and a confirmation with an old high offset would discard the new ones.
            { ...(offsetState.next > 0 && !stale ? { offset: offsetState.next } : {}), timeout: tuning.longPollSeconds, allowed_updates: ['message'], limit: stats.limit },
            { signal, timeoutMs: tuning.longPollSeconds * 1000 + tuning.requestSlackMs, maxBytes: tuning.maxResponseBytes },
          )
        } catch (error) {
          if (!(error instanceof BotApiError) || error.code !== 'response_too_large') throw error
          if (stats.limit > 1) {
            stats.limit = Math.max(1, Math.floor(stats.limit / 2))
            deps.log('telegram: getUpdates answer over the size cap; page size reduced (response_too_large)')
            lastErrorCode = 'response_too_large'
            await tuning.sleep(tuning.minEmptyPollMs, signal)
          } else {
            await skipUnreadable(workspaceId, offsetState.next)
          }
          continue
        }
        if (!Array.isArray(updates)) throw new BotApiError('invalid_response')
        if (stats.state === 'unauthorized' || unauthorizedAlerted) deps.log('telegram: the bot token is accepted again')
        unauthorizedAlerted = false
        fetchFailures = 0
        conflicts = 0
        lastErrorCode = null
        lastPollAt = new Date(tuning.now()).toISOString()
        if (stats.limit < tuning.batchLimit) stats.limit = Math.min(tuning.batchLimit, stats.limit * 2)
        setState('polling')
        await publish()

        const page = updates.slice(0, 100)
        // An id restart after a long idle period: every returned id is below the stored offset. Continue from the first returned id.
        const ids = page.map(idOf).filter((id): id is number => id !== null)
        if (stale && ids.length > 0 && ids.every((id) => id < offsetState.next)) {
          const first = Math.min(...ids)
          await resetTelegramOffset(deps.db, workspaceId, deps.botId, first, new Date(tuning.now()))
          deps.log('telegram: update ids restarted below the stored offset after a long idle period; offset reset (telegram_offset_reset)')
        }
        const replies: Reply[] = []
        let progressed = false
        try {
          for (const raw of page) {
            if (signal.aborted) break // the rest is delivered again after the restart: the offset did not move past them
            if (await handle(raw, workspaceId, botUsername, replies)) progressed = true
          }
          handleFailures = 0
        } finally {
          await flushReplies(replies)
        }
        if (page.length === 0 ? tuning.now() - startedAt < tuning.minEmptyPollMs : !progressed) await tuning.sleep(tuning.minEmptyPollMs, signal)
      } catch (error) {
        if (signal.aborted) break
        if (error instanceof BotApiError) {
          lastErrorCode = `telegram_${error.code}`
          if (error.code === 'unauthorized') {
            if (!unauthorizedAlerted) {
              unauthorizedAlerted = true
              deps.onUnauthorized?.()
              deps.log('telegram: ALERT the bot token was rejected (telegram_unauthorized); retrying every 5 to 15 minutes until it is fixed')
            }
            setState('unauthorized')
            await publish(true)
            await backoff(0, 'unauthorized')
          } else if (error.code === 'conflict') {
            conflicts++
            deps.log(
              conflicts >= tuning.conflictHintAfter
                ? 'telegram: still in conflict (telegram_conflict): is another worker or a webhook active? Run deleteWebhook (docs/telegram-grouping.md, runbook)'
                : 'telegram: another getUpdates consumer or a webhook is active (telegram_conflict); backing off',
            )
            await backoff(conflicts, 'conflict')
          } else if (error.code === 'rate_limited') {
            deps.log('telegram: rate limited (telegram_rate_limited); waiting')
            await backoff(0, 'fixed', error.retryAfterMs ?? 30_000)
          } else {
            fetchFailures++
            deps.log(`telegram: getUpdates failed (telegram_${error.code}); backing off`)
            await backoff(fetchFailures, 'exponential')
          }
        } else {
          handleFailures++ // not reset by a successful getUpdates: a persistence problem keeps escalating
          lastErrorCode = 'telegram_internal'
          deps.log('telegram: persistence or internal error (telegram_internal); backing off')
          await backoff(handleFailures, 'exponential')
        }
      }
    }
    if (stats.state !== 'unauthorized') setState('stopped')
    await publish(true)
  }

  const done = loop().catch(() => {
    setState('stopped')
    deps.log('telegram: poller loop ended unexpectedly (telegram_loop_failed)')
  })
  return {
    stats,
    done,
    stop: async () => {
      abort.abort()
      await done
    },
  }
}
