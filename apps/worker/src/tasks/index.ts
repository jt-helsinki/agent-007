import { mediaDeriveImage } from './media-derive.ts'
import { mediaDownloadFile } from './media-download.ts'
import { storageDeleteOrphans, storageReportOrphans, storageSweepTmp } from './storage-sweep.ts'
import { failNTimes } from './fail-n-times.ts'
import { ping } from './ping.ts'
import { sleep } from './sleep.ts'
// C06 notifications
import { createNotificationsSend } from '../notifications/send.ts'
import { createAppUrlProvider } from '../notifications/app-url.ts'
import { unconfiguredSender, type NotificationSender } from '../notifications/sender.ts'
// end C06
import { aiGenerateSuggestions } from '../ai/generate.ts'
import { listingDelist, listingPublish, listingUpdate } from './listing-commands.ts'
import { listingReconcileUncertain, listingSyncPendingQuantities, listingSyncQuantity } from './listing-maintenance.ts'
import { accountCheckHealth, accountMaintenance, accountRefreshCredential } from './accounts.ts'
import { ordersPollAccount, ordersSchedule } from './orders.ts'
import { listingReconcileAccount, listingReconcileSchedule } from './reconcile.ts'
import { reportsGenerateExport, reportsRunSchedules, reportsSweepExports } from './exports.ts'
import { telegramFinaliseSubmission } from './telegram-finalise-submission.ts'
import type { TaskHandlers } from './types.ts'

export type { TaskContext, TaskHandler, TaskHandlers } from './types.ts'

/**
 * The registry: catalogue task name (packages/db `TASKS`, which also owns the payload schemas) -> handler. Infrastructure tasks only;
 * marketplace, Telegram and AI tasks arrive with their own tasks. Adding a task = a catalogue entry in packages/db + a handler here.
 */
export function buildHandlers(sender: NotificationSender): TaskHandlers {
  return {
    'system.ping': ping,
    'system.fail_n_times': failNTimes,
    'system.sleep': sleep,
    // C06: `sender` is the real Telegram sender (C01) when a bot token is configured, else `unconfiguredSender`; APP_URL is the public base URL of the web app (review link).
    'notifications.send': createNotificationsSend({ sender, appUrl: createAppUrlProvider(process.env.APP_URL, (line) => console.warn(line)) }),
    'telegram.finalise_submission': telegramFinaliseSubmission,
    // AI provider (task C04): fixtures only for now
    'ai.generate_suggestions': aiGenerateSuggestions,
    // Listing commands (task M05)
    'listing.publish': listingPublish,
    'listing.update': listingUpdate,
    'listing.delist': listingDelist,
    // Delisting and quantity sync (task S03)
    'listing.sync_quantity': listingSyncQuantity,
    'listing.sync_pending_quantities': listingSyncPendingQuantities,
    'listing.reconcile_uncertain': listingReconcileUncertain,
    // Account management (task M03)
    'account.refresh_credential': accountRefreshCredential,
    'account.check_health': accountCheckHealth,
    'account.maintenance': accountMaintenance,
    // Order ingestion (task S01)
    'orders.poll_account': ordersPollAccount,
    'orders.schedule': ordersSchedule,
    // Reconciliation (task S04)
    'listing.reconcile_account': listingReconcileAccount,
    'listing.reconcile_schedule': listingReconcileSchedule,
    // Report exports (task RPT03)
    'reports.generate_export': reportsGenerateExport,
    'reports.sweep_exports': reportsSweepExports,
    // Saved and scheduled reports (task RPT04)
    'reports.run_schedules': reportsRunSchedules,
    // Media pipeline (task C03)
    'media.download_file': mediaDownloadFile,
    'media.derive_image': mediaDeriveImage,
    'storage.sweep_tmp': storageSweepTmp,
    'storage.report_orphans': storageReportOrphans,
    'storage.delete_orphans': storageDeleteOrphans,
  }
}

/** The registry of a worker without a bot token: notifications wait (`unconfiguredSender`). */
export const handlers: TaskHandlers = buildHandlers(unconfiguredSender)
