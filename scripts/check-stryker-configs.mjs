#!/usr/bin/env node
// Offline, fast validation of the StrykerJS setup (task C10); part of scripts/check.sh as `pnpm check:mutation-config`.
// A mutation run itself is far too slow for a check (docs/mutation-testing.md), so this proves what can break silently:
//  - the Stryker packages are exact-pinned in the root package.json, all at one version;
//  - every workspace has a stryker.config.mjs that loads, and that validates against Stryker's own JSON schema (ajv, taken from
//    @stryker-mutator/core), so a typo in an option name or value fails here and not an hour into a run;
//  - the `mutate` globs match source files only (no tests, test-support, migrations, generated files) and at least one file each;
//  - reports, the incremental file and the sandbox directory sit under git-ignored paths outside apps/ and packages/;
//  - database-backed workspaces run one runner by default (parallel sandboxes must never share one test database);
//  - the `mutate` and `mutate:<workspace>` scripts exist.
import { spawnSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACES = [
  { name: 'domain', dir: 'packages/domain', runner: 'vitest', database: false, breakRequired: true },
  { name: 'integrations', dir: 'packages/integrations', runner: 'vitest', database: false, breakRequired: true, minBreak: 80 },
  { name: 'db', dir: 'packages/db', runner: 'vitest', database: true, breakRequired: false },
  { name: 'storage', dir: 'packages/storage', runner: 'vitest', database: false, breakRequired: false },
  { name: 'web', dir: 'apps/web', runner: 'vitest', database: true, breakRequired: false },
  { name: 'worker', dir: 'apps/worker', runner: 'command', database: true, breakRequired: false },
]
const NOT_SOURCE = /(^|\/)(test|tests|test-support|test-smoke|drizzle)\/|\.test\.[cm]?[jt]sx?$|\.d\.ts$|routeTree\.gen\.ts$/

const problems = []
const fail = (message) => problems.push(message)

// A run with MUTATE_* set would hide what the defaults are.
delete process.env.MUTATE_CONCURRENCY
delete process.env.MUTATE_SCOPE
delete process.env.MUTATE_TESTS

const rootPackage = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const strykerDeps = Object.entries(rootPackage.devDependencies ?? {}).filter(([name]) => name.startsWith('@stryker-mutator/'))
if (strykerDeps.length === 0) fail('package.json: no @stryker-mutator/* devDependencies')
for (const [name, version] of strykerDeps) if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`package.json: ${name} must be an exact version, found "${version}"`)
if (new Set(strykerDeps.map(([, version]) => version)).size > 1) fail('package.json: every @stryker-mutator/* package must use the same version')
for (const needed of ['@stryker-mutator/core', '@stryker-mutator/vitest-runner']) {
  if (!strykerDeps.some(([name]) => name === needed)) fail(`package.json: ${needed} is missing`)
}

const scripts = rootPackage.scripts ?? {}
for (const name of ['mutate', ...WORKSPACES.map((w) => `mutate:${w.name}`)]) if (!scripts[name]) fail(`package.json: script "${name}" is missing`)

// Stryker's own schema, validated with the ajv that ships with Stryker core.
let validate
try {
  const rootRequire = createRequire(join(ROOT, 'package.json'))
  const corePackage = rootRequire.resolve('@stryker-mutator/core/package.json')
  const coreRequire = createRequire(corePackage)
  const Ajv = coreRequire('ajv')
  const schema = JSON.parse(readFileSync(join(dirname(corePackage), 'schema', 'stryker-schema.json'), 'utf8'))
  validate = new (Ajv.default ?? Ajv)({ allErrors: true, strict: false }).compile(schema)
} catch (error) {
  fail(`could not load the Stryker schema: ${error instanceof Error ? error.message : String(error)}`)
}

const ignored = (path) => spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: ROOT }).status === 0

for (const ws of WORKSPACES) {
  const where = `${ws.dir}/stryker.config.mjs`
  let config
  try {
    config = (await import(pathToFileURL(join(ROOT, where)).href)).default
  } catch (error) {
    fail(`${where}: does not load (${error instanceof Error ? error.message : String(error)})`)
    continue
  }
  if (!config || typeof config !== 'object') {
    fail(`${where}: no default export`)
    continue
  }
  if (validate && !validate(JSON.parse(JSON.stringify(config)))) {
    for (const e of validate.errors ?? []) fail(`${where}: ${e.instancePath || '/'} ${e.message}`)
  }
  if (config.testRunner !== ws.runner) fail(`${where}: testRunner must be "${ws.runner}", found "${config.testRunner}"`)
  if (ws.runner === 'command' && !config.commandRunner?.command) fail(`${where}: the command runner needs commandRunner.command`)
  if (config.incremental !== true) fail(`${where}: incremental must be true`)

  // Only source files are mutated.
  const positive = (config.mutate ?? []).filter((g) => !g.startsWith('!'))
  const negative = (config.mutate ?? []).filter((g) => g.startsWith('!')).map((g) => g.slice(1))
  if (positive.length === 0) fail(`${where}: mutate has no pattern`)
  const cwd = join(ROOT, ws.dir)
  const excluded = new Set(negative.flatMap((g) => globSync(g, { cwd })))
  for (const pattern of positive) {
    const files = globSync(pattern, { cwd }).filter((f) => !excluded.has(f))
    if (files.length === 0) fail(`${where}: mutate pattern "${pattern}" matches no file`)
    for (const file of files) if (NOT_SOURCE.test(file) || file.startsWith('..')) fail(`${where}: "${file}" is not source (tests, test-support, migrations and generated files are never mutated)`)
  }

  // Generated output stays out of git.
  for (const path of [config.incrementalFile, config.htmlReporter?.fileName, config.jsonReporter?.fileName]) {
    if (!path) fail(`${where}: an output path is missing`)
    else {
      const target = resolve(cwd, path)
      if (!ignored(target)) fail(`${where}: "${path}" is not a git-ignored path`)
      if (target.startsWith(`${join(ROOT, 'apps')}/`) || target.startsWith(`${join(ROOT, 'packages')}/`)) fail(`${where}: "${path}" must be outside apps/ and packages/ (reports embed source, and source-scanning tests would read them)`)
    }
  }
  const temp = resolve(cwd, config.tempDirName ?? '.stryker-tmp')
  if (!ignored(join(temp, 'sandbox-x', 'file.ts'))) fail(`${where}: the sandbox directory "${config.tempDirName}" is not git-ignored`)

  // Parallel sandboxes must never share one test database.
  if (ws.database && (config.concurrency ?? 1) !== 1) fail(`${where}: a database-backed workspace must default to concurrency 1 (use MUTATE_CONCURRENCY for per-runner databases)`)
  const brk = config.thresholds?.break
  if (ws.breakRequired && !(typeof brk === 'number' && brk >= (ws.minBreak ?? 90))) fail(`${where}: thresholds.break must be a number of at least ${ws.minBreak ?? 90} once a baseline is recorded`)
  if (brk !== null && brk !== undefined && (typeof brk !== 'number' || brk < 0 || brk > 100)) fail(`${where}: thresholds.break must be null or 0 to 100`)
}

if (problems.length > 0) {
  console.error(`mutation-config: ${problems.length} problem(s)`)
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log(`mutation-config: ${WORKSPACES.length} workspace configs valid (${strykerDeps.map(([n, v]) => `${n.replace('@stryker-mutator/', '')}@${v}`).join(', ')})`)
