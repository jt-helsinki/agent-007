import { createServerFn } from '@tanstack/react-start'
import { getDb } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as O from './operations.core'
import { saveNotificationsInput } from './operations-schemas'
import { requireWorkspace } from './workspace-middleware'

// Settings and operations (task OPS02). Contract: docs/ui-data-contract.md. Every function lists requireAuth AND requireWorkspace; the
// workspace is `context.workspace`, never input. Nothing here talks to Telegram, an AI provider or the filesystem.

const ctxOf = (context: { user: { id: string }; workspace: Parameters<typeof O.getHealthCore>[1]['workspace'] }) => ({ userId: context.user.id, workspace: context.workspace })

/** Worker, Telegram, backup and recovery health plus the reasons for the app-wide attention banner. Cheap; polled once a minute. */
export const getHealth = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('getHealth', async () => O.getHealthCore(getDb(), ctxOf(context))))

/** Everything the Settings screen shows. Read only. */
export const getOperationsStatus = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .handler(({ context }) => mapErrors('getOperationsStatus', async () => O.getOperationsStatusCore(getDb(), ctxOf(context))))

/** Saves the Telegram notification settings (enabled, chat id) with one audit event. The reply carries the masked id only. */
export const saveNotificationSettings = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(saveNotificationsInput)
  .handler(({ data, context }) => mapErrors('saveNotificationSettings', async () => O.saveNotificationSettingsCore(getDb(), ctxOf(context), data)))
