import type { WorkspaceInfo } from '@marketplace/db'

/** What every core function receives from the middleware or `routeContext`: the signed-in user and their workspace. Never built from input. */
export type Ctx = { userId: string; workspace: WorkspaceInfo; /** The Better Auth session id of the request (task M03: the OAuth state is bound to it). Absent only in tests that do not need it. */ sessionId?: string }
