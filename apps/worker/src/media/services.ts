import type { Storage } from '@marketplace/storage'
import type { TelegramFileClient } from '../telegram/file-client.ts'
import type { DeriveFn } from './derive-pool.ts'
import type { AiRuntime } from '../ai/provider.ts'
import type { ListingAdapterResolver } from '../listings/resolver.ts'
import type { AccountServices } from '../accounts/runtime.ts'

/** What the media and storage handlers need besides the database; built once by the process (worker.ts) and given to every handler. */
export type WorkerServices = {
  /** Null when STORAGE_ROOT is not set: the media tasks then fail the attempt (retryable) instead of the process refusing to start. */
  storage: Storage | null
  /** Rooted for the sweep task only (the filesystem adapter has `sweepTmp`; the `Storage` interface does not). */
  sweepTmp: ((maxAgeMs: number) => Promise<number>) | null
  telegramFiles: TelegramFileClient
  derive: DeriveFn
  /** Task C04: the AI provider and budget. Absent (tests that do not need it) = AI off. */
  ai?: AiRuntime
  /** Task M05: gives the listing commands an adapter for an account (M03 wires the real one; tests the mock). Absent: listing commands are refused (`adapter_unavailable`). */
  marketplace?: ListingAdapterResolver
  /** Task M03: the credential vault, the provider catalog and the clock for the account tasks. Absent (tests that do not need it): the account tasks fail their attempt. */
  accounts?: AccountServices
  /** Download time bounds (defaults: 90 s overall, 30 s without a byte); tests shorten them. */
  /** Test seam: replaces `notifyHeldBack` (the held-back notification of a refused file). */
  notifyHeldBack?: typeof import('@marketplace/db').notifyHeldBack
  downloadTimeouts?: { deadlineMs: number; idleMs: number }
}
