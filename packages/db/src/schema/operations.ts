import { sql } from 'drizzle-orm'
import { bigint, boolean, check, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { user } from './auth.ts'
import { productImages, products } from './catalog.ts'
import { createdAt, id, nonNegative, oneOf, updatedAt, version, versionCheck } from './columns.ts'
import { workspaceId } from './workspace.ts'
import { listingRevisions, listings, marketplaceAccounts } from './marketplace.ts'
import { ACTOR_TYPES, DELIVERY_STATES, RETRY_OUTCOMES, MEDIA_KINDS, FILE_DOWNLOAD_STATES, INTENT_STATUSES, JOB_STATUSES, OUTBOX_STATUSES, REPORT_RUN_STATUSES, SEVERITIES, SUBMISSION_STATES } from '@marketplace/domain'

export const telegramSubmissions = pgTable(
  'telegram_submissions',
  {
    id: id(),
    workspaceId: workspaceId(),
    chatId: bigint('chat_id', { mode: 'bigint' }).notNull(),
    senderId: bigint('sender_id', { mode: 'bigint' }).notNull(),
    mediaGroupId: text('media_group_id'),
    /** Alerts and follow-ups for this submission stay quiet until then. */
    quietUntil: timestamp('quiet_until', { withTimezone: true }),
    state: text('state').notNull().default('collecting'),
    caption: text('caption'),
    /** Makes finalisation idempotent: a second finalise with the same key cannot create a second product. */
    finalisationKey: text('finalisation_key'),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('telegram_submissions_media_group_unique').on(t.workspaceId, t.chatId, t.mediaGroupId).where(sql`${t.mediaGroupId} is not null`),
    uniqueIndex('telegram_submissions_finalisation_key_unique').on(t.workspaceId, t.finalisationKey).where(sql`${t.finalisationKey} is not null`),
    index('telegram_submissions_workspace_state_idx').on(t.workspaceId, t.state),
    versionCheck('telegram_submissions', t.version),
    oneOf('telegram_submissions_state_valid', t.state, SUBMISSION_STATES),
  ],
)

export const telegramMessages = pgTable(
  'telegram_messages',
  {
    id: id(),
    workspaceId: workspaceId(),
    submissionId: uuid('submission_id').notNull().references(() => telegramSubmissions.id, { onDelete: 'restrict' }),
    updateId: bigint('update_id', { mode: 'bigint' }).notNull(),
    chatId: bigint('chat_id', { mode: 'bigint' }).notNull(),
    messageId: bigint('message_id', { mode: 'bigint' }).notNull(),
    caption: text('caption'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('telegram_messages_update_unique').on(t.workspaceId, t.updateId),
    unique('telegram_messages_chat_message_unique').on(t.workspaceId, t.chatId, t.messageId),
    index('telegram_messages_submission_idx').on(t.submissionId),
  ],
)

/** One row per Telegram file (photo) of a message: download progress and the product image it became. */
export const telegramFiles = pgTable(
  'telegram_files',
  {
    id: id(),
    workspaceId: workspaceId(),
    messageId: uuid('message_id').notNull().references(() => telegramMessages.id, { onDelete: 'restrict' }),
    fileId: text('file_id').notNull(),
    fileUniqueId: text('file_unique_id'),
    downloadState: text('download_state').notNull().default('pending'),
    productImageId: uuid('product_image_id').references(() => productImages.id, { onDelete: 'restrict' }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    /** Task C09: what the message carried (photo or image document = `image`, video or video document = `video`). Chooses the size cap and inspector of the download. */
    mediaKind: text('media_kind').notNull().default('image'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('telegram_files_message_file_unique').on(t.messageId, t.fileId),
    index('telegram_files_workspace_state_idx').on(t.workspaceId, t.downloadState),
    index('telegram_files_product_image_idx').on(t.productImageId),
    versionCheck('telegram_files', t.version),
    oneOf('telegram_files_download_state_valid', t.downloadState, FILE_DOWNLOAD_STATES),
    oneOf('telegram_files_media_kind_valid', t.mediaKind, MEDIA_KINDS),
    nonNegative('telegram_files_attempts_nonnegative', t.attempts),
  ],
)

export const operationIntents = pgTable(
  'operation_intents',
  {
    id: id(),
    workspaceId: workspaceId(),
    /** Idempotency key of the intended remote operation. */
    operationKey: text('operation_key').notNull(),
    operationType: text('operation_type').notNull(),
    listingId: uuid('listing_id').references(() => listings.id, { onDelete: 'restrict' }),
    revisionId: uuid('revision_id').references(() => listingRevisions.id, { onDelete: 'restrict' }),
    targetType: text('target_type').notNull(),
    targetId: uuid('target_id'),
    expectedProductVersion: integer('expected_product_version'),
    status: text('status').notNull().default('pending'),
    priority: integer('priority').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    queueRef: text('queue_ref'),
    result: jsonb('result'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('operation_intents_key_unique').on(t.workspaceId, t.operationKey),
    index('operation_intents_workspace_status_idx').on(t.workspaceId, t.status, t.priority),
    index('operation_intents_listing_idx').on(t.listingId),
    versionCheck('operation_intents', t.version),
    oneOf('operation_intents_status_valid', t.status, INTENT_STATUSES),
    nonNegative('operation_intents_attempts_nonnegative', t.attempts),
    check('operation_intents_result_is_object', sql`${t.result} is null or jsonb_typeof(${t.result}) = 'object'`),
  ],
)

export const jobRecords = pgTable(
  'job_records',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobType: text('job_type').notNull(),
    /** Reference to the queue's own job (Graphile Worker, task I04). */
    queueJobId: text('queue_job_id'),
    queueName: text('queue_name'),
    entityType: text('entity_type'),
    entityId: uuid('entity_id'),
    operationIntentId: uuid('operation_intent_id').references(() => operationIntents.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('queued'),
    priority: integer('priority').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    lastError: text('last_error'),
    correlationId: text('correlation_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex('job_records_queue_job_unique').on(t.workspaceId, t.queueJobId).where(sql`${t.queueJobId} is not null`),
    index('job_records_status_priority_idx').on(t.workspaceId, t.status, t.priority, t.runAt),
    index('job_records_correlation_idx').on(t.correlationId),
    index('job_records_entity_idx').on(t.entityType, t.entityId),
    versionCheck('job_records', t.version),
    oneOf('job_records_status_valid', t.status, JOB_STATUSES),
    nonNegative('job_records_attempts_nonnegative', t.attempts),
    check('job_records_max_attempts_positive', sql`${t.maxAttempts} >= 1`),
  ],
)

/** Durable handoff of work committed in the same transaction as the business change. */
export const outbox = pgTable(
  'outbox',
  {
    id: id(),
    workspaceId: workspaceId(),
    topic: text('topic').notNull(),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    dedupKey: text('dedup_key'),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('outbox_dedup_unique').on(t.workspaceId, t.dedupKey).where(sql`${t.dedupKey} is not null`),
    index('outbox_pending_idx').on(t.status, t.availableAt),
    oneOf('outbox_status_valid', t.status, OUTBOX_STATUSES),
    nonNegative('outbox_attempts_nonnegative', t.attempts),
    check('outbox_payload_is_object', sql`jsonb_typeof(${t.payload}) = 'object'`),
  ],
)

export const reportDefinitions = pgTable(
  'report_definitions',
  {
    id: id(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    filters: jsonb('filters').notNull().default(sql`'{}'::jsonb`),
    metricVersion: integer('metric_version').notNull(),
    /** Cron-style schedule, null for on-demand only. */
    schedule: text('schedule'),
    ownerUserId: uuid('owner_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    unique('report_definitions_name_unique').on(t.workspaceId, t.name),
    versionCheck('report_definitions', t.version),
    check('report_definitions_metric_version_positive', sql`${t.metricVersion} >= 1`),
    check('report_definitions_filters_is_object', sql`jsonb_typeof(${t.filters}) = 'object'`),
  ],
)

export const reportRuns = pgTable(
  'report_runs',
  {
    id: id(),
    workspaceId: workspaceId(),
    definitionId: uuid('definition_id').references(() => reportDefinitions.id, { onDelete: 'restrict' }),
    /** Null for a scheduled run; a manual run always has the requesting user. */
    requestedBy: uuid('requested_by').references(() => user.id, { onDelete: 'restrict' }),
    trigger: text('trigger').notNull().default('manual'),
    format: text('format'),
    timezone: text('timezone'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    filters: jsonb('filters').notNull().default(sql`'{}'::jsonb`),
    metricVersion: integer('metric_version').notNull(),
    status: text('status').notNull().default('queued'),
    resultKey: text('result_key'),
    checksum: text('checksum'),
    dataAsOf: timestamp('data_as_of', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('report_runs_workspace_status_idx').on(t.workspaceId, t.status, t.createdAt),
    index('report_runs_definition_idx').on(t.definitionId),
    oneOf('report_runs_status_valid', t.status, REPORT_RUN_STATUSES),
    check('report_runs_metric_version_positive', sql`${t.metricVersion} >= 1`),
    oneOf('report_runs_trigger_valid', t.trigger, ['manual', 'schedule']),
    check('report_runs_manual_has_requester', sql`${t.trigger} <> 'manual' or ${t.requestedBy} is not null`),
    oneOf('report_runs_format_valid', t.format, ['csv', 'xlsx', 'pdf', 'html']),
    nonNegative('report_runs_size_nonnegative', t.sizeBytes),
    check(
      'report_runs_success_has_result',
      sql`${t.status} <> 'succeeded' or (${t.resultKey} is not null and ${t.checksum} is not null and ${t.dataAsOf} is not null)`,
    ),
  ],
)

/** Append-only (trigger audit_logs_immutable). Changes are redacted before they are stored: never put secrets here. */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: id(),
    workspaceId: workspaceId(),
    actorType: text('actor_type').notNull(),
    actorUserId: uuid('actor_user_id').references(() => user.id, { onDelete: 'restrict' }),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    change: jsonb('change'),
    correlationId: text('correlation_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_logs_workspace_time_idx').on(t.workspaceId, t.occurredAt),
    index('audit_logs_target_idx').on(t.targetType, t.targetId),
    index('audit_logs_correlation_idx').on(t.correlationId),
    oneOf('audit_logs_actor_type_valid', t.actorType, ACTOR_TYPES),
    check('audit_logs_user_actor_has_user', sql`${t.actorType} <> 'user' or ${t.actorUserId} is not null`),
  ],
)

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    workspaceId: workspaceId(),
    kind: text('kind').notNull(),
    severity: text('severity').notNull().default('info'),
    title: text('title').notNull(),
    body: text('body'),
    dedupKey: text('dedup_key'),
    entityType: text('entity_type'),
    entityId: uuid('entity_id'),
    /** Delivery channel (for example telegram, in_app); open vocabulary. */
    channel: text('channel'),
    deliveryState: text('delivery_state').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** Template parameters: ids and counts only (never a title, a token or a rendered message); the text is rendered at send time. */
    params: jsonb('params').notNull().default(sql`'{}'::jsonb`),
    /** Telegram message id once sent (the sent-state guard makes a redelivered job a no-op). */
    externalMessageId: text('external_message_id'),
    /** Scrubbed `Name: short message` of the last failure or the suppression reason; never a payload, URL or credential. */
    lastError: text('last_error'),
    /** Send lease: set when an attempt claims the row; a second claim inside the lease window is refused. Cleared after a transient failure. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('notifications_workspace_state_idx').on(t.workspaceId, t.deliveryState, t.createdAt),
    index('notifications_dedup_idx').on(t.workspaceId, t.dedupKey),
    /** One notification per logical event and channel: a second enqueue of the same event inserts nothing. */
    uniqueIndex('notifications_dedup_unique').on(t.workspaceId, t.channel, t.dedupKey).where(sql`${t.dedupKey} is not null`),
    oneOf('notifications_severity_valid', t.severity, SEVERITIES),
    oneOf('notifications_delivery_state_valid', t.deliveryState, DELIVERY_STATES),
    nonNegative('notifications_attempts_nonnegative', t.attempts),
  ],
)

/** Typed settings: one row per key; the key's value shape is validated by the application. */
export const settings = pgTable(
  'settings',
  {
    id: id(),
    workspaceId: workspaceId(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [unique('settings_workspace_key_unique').on(t.workspaceId, t.key), versionCheck('settings', t.version)],
)

/**
 * The retry ledger (task S06): one row per failed or deferred attempt of a job, so a retry history survives (`job_records` keeps only the last attempt).
 * Append-only (trigger `job_retry_events_no_update`; rows are deleted only by the retention prune, `pruneRetryEvents`). Holds a FIXED reason code, never a payload,
 * a title, a provider message or an error text.
 */
export const jobRetryEvents = pgTable(
  'job_retry_events',
  {
    id: id(),
    workspaceId: workspaceId(),
    jobType: text('job_type').notNull(),
    /** Graphile's job id (`job_records.queue_job_id`); a deferral's follow-up job has its own id. */
    queueJobId: text('queue_job_id'),
    queueName: text('queue_name'),
    accountId: uuid('account_id').references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    operationIntentId: uuid('operation_intent_id').references(() => operationIntents.id, { onDelete: 'restrict' }),
    /** The attempt this event describes (1 = the first run). */
    attempt: integer('attempt').notNull(),
    maxAttempts: integer('max_attempts').notNull(),
    reasonCode: text('reason_code').notNull(),
    outcome: text('outcome').notNull(),
    /** When the next attempt (or the follow-up of a deferral) is due; null when nothing is queued. */
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    /** When the attempt failed or was deferred. */
    createdAt: createdAt(),
  },
  (t) => [
    index('job_retry_events_workspace_time_idx').on(t.workspaceId, t.createdAt),
    index('job_retry_events_job_idx').on(t.queueJobId),
    index('job_retry_events_intent_idx').on(t.operationIntentId),
    index('job_retry_events_account_time_idx').on(t.accountId, t.createdAt),
    oneOf('job_retry_events_outcome_valid', t.outcome, RETRY_OUTCOMES),
    check('job_retry_events_reason_code_format', sql`${t.reasonCode} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check('job_retry_events_attempt_positive', sql`${t.attempt} >= 1`),
    check('job_retry_events_max_attempts_positive', sql`${t.maxAttempts} >= 1`),
  ],
)

/**
 * What a provider adapter remembers about a write it already applied (task E04a): `outcome` is the recorded result of an idempotency key (a replay answers
 * with it), `pending_create` is the remote id of a create that got that far. Both are a convenience for recovery, never the source of truth: without a row the
 * adapter falls back to scanning the remote (docs/etsy-adapter.md). `key` is the adapter's own, never a title, buyer reference or provider text. `value` is the recorded listing (`remoteListingSchema`), so it DOES hold the seller's own listing title and url for the retention window (no buyer data; docs/privacy.md). Rows not
 * updated within the retention window are deleted by the writer.
 */
export const providerOutcomes = pgTable(
  'provider_outcomes',
  {
    id: id(),
    workspaceId: workspaceId(),
    accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'restrict' }),
    kind: text('kind').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    createdAt: createdAt(),
    /** The age the retention window counts from: an upsert of the same key renews it. */
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('provider_outcomes_key_unique').on(t.accountId, t.kind, t.key),
    index('provider_outcomes_age_idx').on(t.accountId, t.updatedAt),
    check('provider_outcomes_kind_valid', sql`${t.kind} in ('outcome', 'pending_create')`),
    check('provider_outcomes_key_bounded', sql`char_length(${t.key}) between 1 and 600`),
    check('provider_outcomes_value_is_object', sql`jsonb_typeof(${t.value}) = 'object'`),
  ],
)
