#!/usr/bin/env node
// Offline check of the operator guide (task H06); part of scripts/check.sh as `pnpm check:ops-docs`. It proves what can rot silently in docs/operations:
//  - every relative Markdown link points at an existing file, and a `#anchor` matches a heading of that file;
//  - every `pnpm <script>` and `pnpm --filter <workspace> <script>` (in inline code or a fenced block) names a script that exists;
//  - every path under scripts/, infrastructure/, apps/, packages/, docs/ or a compose*.yaml file named in code exists (git-ignored local
//    files and `temp/` are allowed from a short list; a token with `<`, `*`, `{`, `$` or `...` is a placeholder and is skipped);
//  - every upper-case environment variable name in backticks (6+ characters) is mentioned by some tracked file outside docs/operations.
// It cannot tell whether a described behaviour is still true: when the code behind a statement changes, update the page.
// Usage: node scripts/check-ops-docs.mjs [docs directory]   (default docs/operations; the repository root is fixed)
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = resolve(process.argv[2] ?? join(ROOT, 'docs/operations'))
const IGNORED_LOCAL = ['infrastructure/docker/stack.env', 'infrastructure/docker/backup.env', 'infrastructure/docker/backup.password', 'apps/web/.env', 'temp/']
const PNPM_BUILTINS = new Set(['install', 'i', 'add', 'remove', 'update', 'dlx', 'exec', 'run', 'licenses', 'deploy'])
const problems = []
const fail = (file, line, msg) => problems.push(`${relative(ROOT, file)}:${line}: ${msg}`)

const rootScripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts ?? {}
const workspaces = new Map()
for (const pattern of ['apps/*/package.json', 'packages/*/package.json']) {
  for (const f of globSync(pattern, { cwd: ROOT })) {
    const pkg = JSON.parse(readFileSync(join(ROOT, f), 'utf8'))
    workspaces.set(pkg.name, pkg.scripts ?? {})
  }
}

const mdFiles = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n)
  return statSync(p).isDirectory() ? mdFiles(p) : n.endsWith('.md') ? [p] : []
})
const slug = (h) => h.trim().toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')
const anchorsOf = (file) => new Set(readFileSync(file, 'utf8').split('\n').filter((l) => /^#{1,6}\s/.test(l)).map((l) => slug(l.replace(/^#{1,6}\s+/, ''))))

// Tracked text, for the environment variable check (outside the guide itself).
const trackedHas = (name) => {
  const r = spawnSync('git', ['grep', '-q', '-w', '-F', '-e', name, '--', '.', ':(exclude)docs/operations', ':(exclude)scripts/check-ops-docs.mjs'], { cwd: ROOT })
  return r.status === 0
}
const varCache = new Map()
const varKnown = (name) => (varCache.has(name) ? varCache.get(name) : (varCache.set(name, trackedHas(name)), varCache.get(name)))

function checkPnpm(file, n, command) {
  const parts = command.trim().split(/\s+/)
  if (parts[0] !== 'pnpm') return
  let i = 1
  let scripts = rootScripts
  let where = 'package.json'
  if (parts[i] === '--filter') {
    const ws = parts[i + 1]
    if (!workspaces.has(ws)) return fail(file, n, `\`${command}\`: unknown workspace ${ws}`)
    scripts = workspaces.get(ws)
    where = `workspace ${ws}`
    i += 2
  }
  if (parts[i] === 'run') i += 1
  const name = parts[i]
  if (name === undefined || name.startsWith('-') || name.startsWith('<') || name.includes('*')) return
  if (name in scripts) return
  if (where === 'package.json' && PNPM_BUILTINS.has(name)) return
  fail(file, n, `\`${command}\`: no script "${name}" in ${where}`)
}

function checkPaths(file, n, text) {
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^[("'`]+|[)"'`,;:.]+$/g, '')
    if (!/^(?:scripts|infrastructure|apps|packages|docs|temp)\/|^compose[\w.-]*\.ya?ml$/.test(token)) continue
    if (/[<*{$]|\.\.\./.test(token)) continue
    if (IGNORED_LOCAL.some((p) => token === p || token.startsWith(p))) continue
    if (!existsSync(join(ROOT, token))) fail(file, n, `path \`${token}\` does not exist`)
  }
}

for (const file of mdFiles(DOCS)) {
  const lines = readFileSync(file, 'utf8').split('\n')
  let fenced = false
  const own = anchorsOf(file)
  lines.forEach((line, idx) => {
    const n = idx + 1
    if (/^\s*```/.test(line)) { fenced = !fenced; return }
    if (fenced) {
      const code = line.replace(/#.*$/, '')
      for (const m of code.split(/&&|\|\|/)) { const c = m.trim(); if (c.startsWith('pnpm ')) checkPnpm(file, n, c) }
      checkPaths(file, n, code)
      return
    }
    // Markdown links (not inside code spans).
    const noCode = line.replace(/`[^`]*`/g, '')
    for (const m of noCode.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = m[1]
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue
      const [pathPart, anchor] = target.split('#')
      const dest = pathPart === '' ? file : resolve(dirname(file), pathPart)
      if (!existsSync(dest)) { fail(file, n, `broken link ${target}`); continue }
      if (anchor && dest.endsWith('.md')) {
        const set = dest === file ? own : anchorsOf(dest)
        if (!set.has(anchor)) fail(file, n, `link ${target}: no heading "${anchor}" in ${relative(ROOT, dest)}`)
      }
    }
    // Inline code spans.
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const span = m[1].trim()
      if (span.startsWith('pnpm ')) checkPnpm(file, n, span)
      checkPaths(file, n, span)
      if (/^[A-Z][A-Z0-9_]{5,}$/.test(span) && !varKnown(span)) fail(file, n, `\`${span}\`: no tracked file outside docs/operations mentions this variable`)
    }
  })
}

if (problems.length > 0) {
  console.error(problems.join('\n'))
  console.error(`check-ops-docs: ${problems.length} problem(s)`)
  process.exit(1)
}
console.log(`check-ops-docs: ok (${mdFiles(DOCS).length} pages)`)
