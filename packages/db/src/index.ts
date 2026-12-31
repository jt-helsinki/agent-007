// Public surface of @marketplace/db. Tables, enums and relations, the stock transaction layer (inventory.ts) and the client. The closed
// value lists live in @marketplace/domain (this package imports them; they are not re-exported). The column builders stay internal.
export { getDb, dbFromPool, databaseUrl, schema } from './client.ts'
export type { Db, DbOptions, DbOrTx, Tx } from './client.ts'
export * from './schema/index.ts'
export { applyInventoryMovement, applyInventoryMovements, inventoryLedgerSum, transitionProductStatus, InventoryError } from './inventory.ts'
export type { ApplyMovementInput, InventoryResult, MovementCommand, MovementRow, ProductStock } from './inventory.ts'
export * from './jobs/index.ts'
export { ensureWorkspaceForOwner, findWorkspaceForUser } from './workspace.ts'
export { mirrorClerkUser, normaliseEmail, ClerkMirrorError, type ClerkIdentity, type MirroredUser, type ClerkMirrorErrorCode } from './clerk-users.ts'
export type { WorkspaceInfo } from './workspace.ts'
export { recordAudit, listAudit, redactChange, isSecretKey, REDACTED, AUDIT_MAX_PAGE_SIZE } from './audit.ts'
export type { AuditEntry, AuditInput, AuditActor, AuditSource } from './audit.ts'
export {
  listProducts, listProductFacets, getProduct, createProduct, updateProduct, nextSku, escapeLike, ProductError, pgErrorOf,
  PRODUCT_SORTS, PRODUCT_MAX_PAGE_SIZE, SEARCH_MAX_TOKENS, SKU_PREFIX, SKU_SEQUENCE_KEY, PATCH_FIELDS,
} from './products.ts'
export type { ProductRow, ProductListItem, ProductSort, ListProductsQuery, CreateProductInput, ProductPatch, PatchField, UpdateProductInput, UpdateProductResult, ProductErrorCode } from './products.ts'
export {
  listProductImages, getProductImage, getProductImageForAccount, addProductImage, setImageDerivatives, setPrimaryImage, reorderProductImages, deleteProductImage, deleteProduct, MAX_IMAGES_PER_PRODUCT,
} from './product-images.ts'
export type { ProductImageRow, AddImageInput } from './product-images.ts'
export { imageVariantSchema, imageVariantsSchema, parseImageVariants } from './image-variants.ts'
export type { ImageVariant } from './image-variants.ts'
export { inTransaction, withDeadlockRetry } from './tx.ts'
export { ADVISORY_LOCKS } from './locks.ts'
export {
  suggestionPayloadSchema, parseSuggestionPayload, getAiAvailability, getSuggestionOverview, fieldsChangedSince, applySuggestionFields, dismissSuggestion,
  requestRegeneration, withdrawRegeneration, SuggestionError, SUGGESTION_FIELD_SCHEMAS, SUPPORTED_SCHEMA_VERSIONS, IMAGE_ACTIONS, AI_ENABLED_KEY, AI_ACTIONS, currentValuesOf, strictSuggestionPayloadSchema,
} from './ai-suggestions.ts'
export { AI_REQUEST_OUTCOMES } from './ai-actions.ts'
export type { AiRequestOutcome } from './ai-actions.ts'
export {
  AI_CLAIM_LEASE_MS, readGenerationInput, findOpenRegenerationRequest, openRequestOf, consumeRegenerationRequest, findActiveGeneration, startGeneration, claimGeneration,
  succeedGeneration, failGeneration, releaseGeneration, supersedeStaleGenerations, monthlySpendMicros, recentFailures, advanceBaseline,
} from './ai-generation.ts'
export type { GenerationInput, GenerationImage, GenerationKey, ActiveGeneration, GenerationResult } from './ai-generation.ts'
export type {
  GenerationRow, AiAvailability, SuggestionOverview, ApplySuggestionInput, ApplySuggestionResult, RegenerationRequestResult, SuggestionErrorCode,
} from './ai-suggestions.ts'
export {
  enqueueNotification, notifyHeldBack, getNotification, claimNotificationAttempt, markNotificationSent, markNotificationSuppressed, recordNotificationFailure,
  readNotificationSettings, readNotificationProduct, readNotificationAccountName, readNotificationExportExists, releaseNotificationClaim, resendNotification, reconcilePendingNotifications, deferNotificationSend, CLAIM_LEASE_MS, NotificationStoreError, TELEGRAM_CHANNEL, NOTIFICATION_SETTINGS_KEY,
} from './notifications.ts'
export type { EnqueueNotificationInput, EnqueuedNotification, NotificationRecord, NotificationSettings, NotificationProduct } from './notifications.ts'
export {
  recordIncomingMessage, requestFinalisation, cancelSubmission, finaliseSubmission, getSubmission, listSubmissionFiles, getCaptureTimings, SubmissionConflictError,
  setTelegramHooks, resetTelegramHooks, telegramHooksAreDefault, DEFAULT_TELEGRAM_HOOKS, FINALISE_TASK, CAPTURE_SETTING_KEY,
} from './telegram-submissions.ts'
export {
  TELEGRAM_OFFSET_KEY, TELEGRAM_SKIPPED_KEY, TELEGRAM_STATUS_KEY, TELEGRAM_SKIPPED_MAX, readTelegramOffset, readTelegramOffsetState, resetTelegramOffset, readTelegramSkipped,
  persistTelegramUpdate, writeTelegramStatus, seedTelegramNotificationSettings,
} from './telegram-offset.ts'
export type { PersistedUpdate, TelegramOffsetState, SkippedEntry } from './telegram-offset.ts'
export { FILE_ERROR_LATE, FILE_ERROR_CANCELLED, FILE_ERROR_PRODUCT_CLOSED, FILE_ERROR_IMAGE_DELETED, FILE_DECISION_CODES } from './telegram-file-errors.ts'
export type { FileDecisionCode } from './telegram-file-errors.ts'
export type { IncomingMessage, IntakeResult, CommandResult, RequestFinalisationResult, CancelResult, FinaliseResult, SubmissionRow, TelegramHooks, FilesPendingEvent, TelegramSubmissionEvent } from './telegram-submissions.ts'
export {
  imageIdForTelegramFile, uuidV5, loadTelegramFileContext, attachTelegramImage, attachRefusal, recordTelegramFileFailure, telegramPhotoCounts, knownImageKeys, MediaAttachError,
  enqueueDownload, enqueueFileDownloads, retryTelegramFile, reconcileStrandedMedia, RETRYABLE_REASON, DOWNLOAD_QUEUE, DOWNLOAD_MAX_ATTEMPTS,
} from './telegram-media.ts'
export type { TelegramFileContext, AttachInput, AttachRefusal, TelegramPhotoCounts } from './telegram-media.ts'
export {
  readHealthSnapshot, readOperationsSnapshot, saveNotificationSettings, backupStatusSchema, BACKUP_STATUS_KEY, RECOVERY_MODE_KEY, CHAT_ID_PATTERN,
} from './operations-status.ts'
export type { OperationsSnapshot, OperationsSettingRow, BackupStatusRecord, SaveNotificationSettingsInput, SaveNotificationSettingsResult } from './operations-status.ts'
export {
  previewListingCommand, requestListingCommands, requestDelistInTransaction, claimListingIntent, markWriteStarted, settleListingIntent, recordRemoteObservation, readDraftMedia, listBatchResults,
  loadCommandTarget, readMaterialContent, requiredFieldsFromCapabilities, listingQueueName, ListingCommandError, LISTING_COMMAND_LEASE_MS, MAX_COMMAND_TARGETS, END_REASONS,
} from './listing-commands.ts'
export type {
  CommandTarget, TargetResult, TargetDecision, RequestListingCommandsInput, ClaimedIntent, ClaimResult, SettleInput, SettleResult, BatchResultRow, EndReason, LoadedTarget, RequiredFieldsOf,
} from './listing-commands.ts'
// Task S03: quantity sync (`listing.sync_quantity`)
export {
  requestQuantitySyncInTransaction, requestQuantitySyncs, findQuantityDrift, findStuckUncertainIntents, claimQuantityIntent, loadQuantityTarget, settleQuantityIntent, providerOfStoredCapabilities, toQuantitySnapshot,
} from './listing-quantity.ts'
export type {
  QuantityRequestResult, QuantityRequestDecision, RequestQuantitySyncInput, ClaimedQuantityIntent, QuantityClaimResult, LoadedQuantityTarget, SettleQuantityInput,
} from './listing-quantity.ts'
// end S03
export { commitSale, runCommitSale, restockSale, SaleError } from './sales.ts'
export type { CommitSaleInput, CommitSaleResult, DelistOutcome, RestockSaleInput, RestockSaleResult } from './sales.ts'
export { ingestVerifiedOrder, ingestOrder, rematchUnmatchedLines, findListingMatch, OrderIngestError } from './order-ingestion.ts'
export type { IngestOrderInput, IngestResult, IngestedLine, ListingMatch, RematchResult } from './order-ingestion.ts'
// Task S05: sales screen reads and writes
export { listSaleRows, getSaleDetailRow, listConflictRows, getConflictDetail, figuresOf, syncStateOf, SALES_MAX_PAGE_SIZE, SALES_SORTS, AUDIT_DETAIL_LIMIT } from './sales-read.ts'
export type {
  SalesQuery, SaleRow, SaleDetail, FinanceEntryView, MovementView, RemovalView, AuditView, ConflictQuery, ConflictRow, ConflictDetail, CompetingSale, ConflictFilter, SaleConflictStatus, SyncState, SalesSort,
} from './sales-read.ts'
export { previewManualSale, recordManualSale, recordFinanceAdjustment, previewRestock, confirmRestock, resolveConflict, SalesError, MANUAL_SALE_SOURCES } from './sales-write.ts'
export type {
  SalesErrorCode, ManualSaleInput, ManualSalePreview, ManualSaleResult, ManualSaleSource, AdjustmentInput, AdjustmentResult, RestockPreview, ConfirmRestockInput, ConfirmRestockResult, ResolveConflictInput, ResolveConflictResult,
} from './sales-write.ts'
export { lineSaleSums } from './sales.ts'
// end S05
export { claimOrdersPoll, saveOrdersScan, releaseOrdersPoll, readOrdersCursor } from './order-sync.ts'
export type { PollClaim } from './order-sync.ts'
export { productConditions } from './products.ts'
export { toMaterialContent, payloadOfRevision } from './listing-commands.ts'
export {
  readListingMatrix, readFlatListings, loadCells, buildCell, accountColumn, cellStateSql, errorCode, MATRIX_MAX_PAGE_SIZE, MATRIX_MAX_COLUMNS, MATRIX_FLAT_SUGGESTED_FROM,
} from './listing-matrix.ts'
export type {
  AccountColumn, CellView, CellFacts, CellPair, LastIntent, MatrixQuery, MatrixResult, MatrixProduct, FlatQuery, FlatResult, FlatRow, ListingFilters, DriftFilter, CellStateColumns,
} from './listing-matrix.ts'
export {
  prepareListings, readChannelView, readListingCells, readListingAccounts, readRevisionSnapshot, updateListingOverrides, approveListingRevisions, ListingError, VALIDATION_SNAPSHOT_VERSION,
} from './listing-channel.ts'
export type {
  PrepareResult, PrepareDecision, ChannelView, RevisionSummary, RevisionSnapshot, UpdateOverridesResult, ApproveTarget, ApproveResult, ApproveDecision, ListingErrorCode,
} from './listing-channel.ts'
export { Keyring, VaultError, credentialAad, verifierAad, VAULT_FAILURE_CODES } from './credential-keyring.ts'
export type { VaultFailureCode, Sealed } from './credential-keyring.ts'
export { CredentialVault, credentialSecretsSchema } from './credential-vault.ts'
export type { CredentialSecrets, VaultScope, VaultReadResult, VaultWriteResult } from './credential-vault.ts'
export {
  AccountError, listAccountSummaries, getAccountSummary, loadAccountForAdapter, createOAuthAttempt, consumeOAuthAttempt, connectAccount, setAccountEnabled, disconnectAccount,
  recordAccountHealth, claimRefresh, commitRefresh, failRefresh, releaseRefresh, listConnectedAccounts, purgeOrphanCredentials, purgeExpiredOAuthAttempts, removeCredentialIfUnreferenced,
} from './accounts.ts'
export type {
  AccountErrorCode, AccountSummaryRow, AccountForAdapter, OAuthAttemptInput, ConsumedAttempt, ConsumeResult, ConnectInput, ManageResult, HealthRecord, HealthWriteResult, RefreshClaim,
} from './accounts.ts'
export {
  claimReconcileRun, finishReconcileRun, requestReconcileRun, listReconcilableAccounts, loadReconcileSubject, applyReconcileFindings, listDifferences, readRunStatuses, openDifferenceIdsByListing,
  readRemote, readBaseline, clipTitle, emptyCounts, reconcileQueueName, reconcileJobKey, RECONCILE_LEASE_MS, RECONCILE_MAX_PAGE_SIZE, RECONCILE_SCHEDULE_JOB_KEY,
} from './reconciliation.ts'
export type {
  DifferenceRow, RunRow, RemoteSnapshot, BaselineSnapshot, ClaimRun, FinishRun, RequestReconcileResult, LocalListingFacts, ReconcileSubject, Finding, ApplyCounts, DifferenceQuery, RunStatusRow,
} from './reconciliation.ts'
export { previewResolution, resolveDifference } from './reconciliation-resolve.ts'
export type { ResolveInput, ResolveResult, PreviewResult } from './reconciliation-resolve.ts'
// --- S06 reliability ---
export { readRateLimit, readRateLimits, recordRateLimit, clearRateLimit, rateLimitKey, RATE_LIMIT_KEY_PREFIX } from './rate-limit.ts'
export type { RecordRateLimitInput } from './rate-limit.ts'
// --- end S06 ---
export { recordRetryEvent, recordJobRetry, listRetries, retrySummaryByAccount, pruneRetryEvents } from './retry-ledger.ts'
export type { RetryEventInput, RetryQuery, RetryRow, RetrySummary } from './retry-ledger.ts'
export { createProviderOutcomeStore, PROVIDER_OUTCOME_RETENTION_DAYS } from './provider-outcomes.ts'
export type { ProviderOutcomeKind, ProviderOutcomeStore } from './provider-outcomes.ts'
export { readSyncHealth, ORDERS_POLL_SETTING } from './sync-health.ts'
export type { SyncHealthRow } from './sync-health.ts'
// --- OPS01 ---
export {
  listJobHistory, getJobDetail, getCorrelation, readAutomationOverview, listAlerts, listFailedFiles, retryJob, resendAlert, retryFailedFile, repairJobLedger, repairMedia, repairNotifications,
  AUTOMATION_PAGE_MAX, ALERT_VIEWS, FAILED_WINDOW_DAYS, LONG_RUNNING_MS,
} from './automation.ts'
export type {
  JobHistoryQuery, JobHistoryRow, JobDetailRow, CorrelationView, AutomationOverview, AlertRow, FailedFileRow, AutomationActor, RetryJobResult, ResendAlertResult, RetryFileResult, RepairKind, RepairResult,
} from './automation.ts'
export { runReport, ReportError, REPORT_IMPLEMENTATIONS } from './reporting.ts'
export type {
  Amount, MetricResult, SalesRevenueRow, SalesRevenueResult, ContributionRow, FeesRefundsRow, ValuationRow, AgeBucketRow, InventoryAgeRow, SellThroughRow, CoverageRow, CoverageData,
  AutomationData, ReportMetrics, ReportRun,
} from './reporting.ts'
export {
  createReportExport, getReportExport, listReportExports, claimReportExport, releaseReportExport, markReportExportReady, markReportExportFailed, listExpiredExports, markReportExportExpired,
  failStuckReportExports, createReportExportTx, knownExportKeys, readRetentionDays, normaliseMetricIds, ReportExportError, EXPORT_QUEUE, EXPORT_SWEEP_JOB_KEY, EXPORT_SWEEP_INTERVAL_MS, EXPORT_LIST_LIMIT,
} from './report-exports.ts'
export type { ReportExportRow, ReportExportErrorCode, CreateReportExportInput, ExportClaimResult, ReadyInput, ExpiredExport } from './report-exports.ts'
export {
  createSavedReport, updateSavedReport, deleteSavedReport, getSavedReport, listSavedReports, listSavedReportRuns, latestSavedReportRuns, requestSavedReportRun, runDueSavedReport, runDueSavedReports,
  pruneSavedReportRuns, toSavedReportRow, SavedReportError, SAVED_REPORT_SCHEDULE_JOB_KEY, SAVED_REPORT_SCHEDULE_INTERVAL_MS, SAVED_REPORT_RUN_RETENTION_DAYS,
} from './saved-reports.ts'
export type {
  SavedReportRow, SavedReportRunRow, SavedReportErrorCode, CreateSavedReportInput, UpdateSavedReportInput, UpdateSavedReportResult, DueRunResult, DueRunsSummary,
} from './saved-reports.ts'
export { parseRecoveryMode, readRecoveryMode, startRecoveryMode, recoveryChecklist, resumeRecovery, releaseIntentClaim } from './recovery.ts'
export type { RecoveryMode, StartRecoveryInput, AccountRecoveryCheck, RecoveryChecklist, ResumeRecoveryInput, ResumeRecoveryResult } from './recovery.ts'
