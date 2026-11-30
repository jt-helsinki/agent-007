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
export type AttentionReasonCode = 'recovery_mode' | 'worker_stale' | 'telegram_unauthorized' | 'telegram_conflict' | 'backup_old' | 'backup_failed'
export type AttentionReasonDto = { code: AttentionReasonCode; title: string; detail: string }
export type HealthDto = {
  checkedAt: string
  worker: WorkerHealthDto
  telegram: TelegramHealthDto
  backup: BackupHealthDto
  recovery: { active: boolean; since: string | null }
  reasons: AttentionReasonDto[]
}

export type OperationsStatusDto = HealthDto & {
  notifications: { enabled: boolean; chatIdMasked: string | null }
  ai: { enabled: boolean; state: 'not_configured' | 'disabled' | 'enabled'; providerConfigured: false; generations: number; succeeded: number; failed: number; costs: { currency: string; amount: string }[] }
  storage: { images: number; videos: number; originalsBytes: number; derivativesBytes: number }
  jobs: { lastFinishedAt: string | null; queued: number; failed: number }
}

export type SaveNotificationsResultDto = { ok: true; enabled: boolean; chatIdMasked: string | null }
