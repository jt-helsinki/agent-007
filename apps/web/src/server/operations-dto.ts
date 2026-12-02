// Wire types of the Settings and operations screen (task OPS02). Import with `import type`. No chat id, token, path or secret ever appears
// here: the notification chat id is reduced to a masked form on the server, the Telegram allowlist is a COUNT.

export type WorkerHealthDto = { state: 'ok' | 'stale' | 'none'; lastBeatAt: string | null; ageSeconds: number | null; version: string | null }
export type TelegramStateDto = 'not_configured' | 'running' | 'backoff' | 'conflict' | 'unauthorized' | 'stopped' | 'stale'
export type TelegramHealthDto = {
  state: TelegramStateDto
  lastPollAt: string | null
  lastErrorCode: string | null
  updatedAt: string | null
  accepted: number | null
  dropped: number | null
  skipped: number | null
  /** How many Telegram user ids may send photos (a count, never the ids). Null when the poller has not reported it. */
  allowlistCount: number | null
}
export type BackupHealthDto = {
  state: 'not_reported' | 'ok' | 'failed' | 'old'
  finishedAt: string | null
  ageHours: number | null
  stage: string | null
  check: 'structure' | 'deep' | null
}
/** Sync health (task S06, N12): one row per connected account and kind of sync. `provider_delay` = the provider asked us to wait (rate limit or outage): shown as such, not as our stale. */
export type SyncAccountHealthDto = {
  accountId: string
  accountName: string
  scope: 'orders' | 'reconcile'
  state: 'ok' | 'stale' | 'provider_delay'
  ageSeconds: number
  thresholdSeconds: number
  cause: 'rate_limited' | 'unavailable' | null
  needsReconnect: boolean
  lastSuccessAt: string | null
}
export type SyncHealthDto = { accounts: SyncAccountHealthDto[] }
export type AttentionReasonCode = 'recovery_mode' | 'worker_stale' | 'telegram_unauthorized' | 'telegram_conflict' | 'backup_old' | 'backup_failed' | 'sync_stale' | 'sync_provider_delay'
export type AttentionReasonDto = { code: AttentionReasonCode; title: string; detail: string }
export type HealthDto = {
  checkedAt: string
  worker: WorkerHealthDto
  telegram: TelegramHealthDto
  backup: BackupHealthDto
  recovery: { active: boolean; since: string | null }
  /** Per account and kind of sync (orders, reconciliation): when it last succeeded and whether that is too long ago. */
  sync: SyncHealthDto
  reasons: AttentionReasonDto[]
}

export type OperationsStatusDto = HealthDto & {
  notifications: { enabled: boolean; chatIdMasked: string | null }
  ai: { enabled: boolean; state: 'not_configured' | 'disabled' | 'enabled'; providerConfigured: false; generations: number; succeeded: number; failed: number; costs: { currency: string; amount: string }[] }
  storage: { images: number; videos: number; originalsBytes: number; derivativesBytes: number }
  jobs: { lastFinishedAt: string | null; queued: number; failed: number }
}

export type SaveNotificationsResultDto = { ok: true; enabled: boolean; chatIdMasked: string | null }
