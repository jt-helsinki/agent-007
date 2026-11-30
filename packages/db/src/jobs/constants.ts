/** Graphile Worker's schema name. Kept in a dependency-free module so the grants and the enqueue SQL do not import graphile-worker. */
export const GRAPHILE_SCHEMA = 'graphile_worker'
/** Named queue of `ai.generate_suggestions` (task C04): provider calls run ONE AT A TIME, so the monthly budget check and the spend it reads cannot race. */
export const AI_QUEUE_NAME = 'ai:generate'
