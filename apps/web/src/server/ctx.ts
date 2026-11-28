import type { WorkspaceInfo } from '@marketplace/db'

/** What every core function receives from the middleware or `routeContext`: the signed-in user and their workspace. Never built from input. */
export type Ctx = { userId: string; workspace: WorkspaceInfo }
