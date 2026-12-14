// Shared StrykerJS settings (task C10). Each workspace has its own stryker.config.mjs that calls `strykerConfig`.
// Docs: docs/mutation-testing.md. Generated output (incremental file, reports) goes to <repo>/.stryker/<workspace>/, the sandboxes to
// <repo>/.stryker-tmp-<workspace>/; both are git-ignored and OUTSIDE apps/ and packages/ on purpose: the reports and the incremental
// file embed copies of the source, and tests that scan the source tree (for example the worker's TELEGRAM_BOT_TOKEN guard) must not see them.

/** @param {{ workspace: string, exclude?: string[], perWorkerDatabases?: boolean, mutate: string[], runner?: 'vitest' | 'command', concurrency?: number, thresholds?: { high?: number, low?: number, break: number | null }, extra?: Record<string, unknown> }} o */
export function strykerConfig(o) {
  // Database-backed workspaces with more than one runner: every Stryker runner process gets its own test database
  // (packages/db/src/testing.ts reads this flag and STRYKER_MUTATOR_WORKER). The child processes inherit this environment.
  const concurrency = process.env.MUTATE_CONCURRENCY ? Number(process.env.MUTATE_CONCURRENCY) : (o.concurrency ?? 4)
  if (o.perWorkerDatabases && concurrency > 1) process.env.MARKETPLACE_TEST_DB_PER_WORKER = '1'
  return {
    $schema: 'https://raw.githubusercontent.com/stryker-mutator/stryker-js/master/packages/core/schema/stryker-schema.json',
    testRunner: o.runner ?? 'vitest',
    // Optional: a scoped Vitest config (MUTATE_VITEST_CONFIG=vitest.gate.config.ts) to mutation test one area against its own tests only; unset means the workspace's vitest.config.ts.
    ...(process.env.MUTATE_VITEST_CONFIG && (o.runner ?? 'vitest') === 'vitest' ? { vitest: { configFile: process.env.MUTATE_VITEST_CONFIG } } : {}),
    plugins: o.runner === 'command' ? [] : ['@stryker-mutator/vitest-runner'],
    // Only source: tests, test-support, generated files and migrations are excluded by `exclude` (per workspace).
    mutate: [...o.mutate, ...(o.exclude ?? []).map((g) => `!${g}`)],
    // TypeScript 7 (native) has no JavaScript API, and Stryker core's tsconfig rewriter calls it
    // (`ts.parseConfigFileTextToJson`). Pointing it at a file that does not exist skips the rewrite; the
    // sandbox copy of tsconfig.json is still read by Vitest itself. See docs/mutation-testing.md.
    tsconfigFile: 'stryker-no-tsconfig.json',
    incremental: true,
    incrementalFile: `../../.stryker/${o.workspace}/incremental.json`,
    reporters: ['clear-text', 'progress', 'html', 'json'],
    htmlReporter: { fileName: `../../.stryker/${o.workspace}/reports/mutation.html` },
    jsonReporter: { fileName: `../../.stryker/${o.workspace}/reports/mutation.json` },
    // Sandboxes live at <repo>/.stryker-tmp-<workspace>/sandbox-*/ so that tests reading repo files with a relative path
    // (for example `../../../docs/architecture.md` from test/) resolve the same way as in the real tree.
    tempDirName: `../../.stryker-tmp-${o.workspace}`,
    cleanTempDir: true,
    coverageAnalysis: 'perTest',
    concurrency,
    timeoutMS: 10000,
    timeoutFactor: 2,
    thresholds: { high: 90, low: 75, ...(o.thresholds ?? { break: null }) },
    ...(o.extra ?? {}),
  }
}
