// Static guards for the Telegram secrets (task C01). No database, no network.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { scrubText } from '@marketplace/db'
import { FAKE_TOKEN } from '../test-support/fake-bot-api.ts'

const root = resolve(import.meta.dirname, '../../..')
const walk = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (['node_modules', 'dist', '.output', '.tanstack', '.nitro'].includes(e.name) ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    : []
const SOURCE = /\.(ts|tsx|mts|js|mjs|json|ya?ml|sh|py|env\.example|toml)$/

test('only the worker config and the Telegram module reference TELEGRAM_BOT_TOKEN (source of apps and packages)', () => {
  const allowed = new Set(['apps/worker/src/config.ts'])
  const offenders = [...walk(join(root, 'apps')), ...walk(join(root, 'packages'))]
    .filter((f) => SOURCE.test(f) && !relative(root, f).includes('/test'))
    .filter((f) => !allowed.has(relative(root, f)) && !relative(root, f).startsWith('apps/worker/src/telegram/'))
    .filter((f) => readFileSync(f, 'utf8').includes('TELEGRAM_BOT_TOKEN'))
    .map((f) => relative(root, f))
  assert.deepEqual(offenders, [])
})

test('the bot token object leaves the config only through the worker wiring and the Telegram module (no other source reads `.telegram.token`)', () => {
  const offenders = walk(join(root, 'apps/worker/src'))
    .filter((f) => SOURCE.test(f) && !relative(root, f).startsWith('apps/worker/src/telegram/') && relative(root, f) !== 'apps/worker/src/config.ts' && relative(root, f) !== 'apps/worker/src/worker.ts')
    .filter((f) => /telegram\??\.token|\.token\b/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(root, f))
  assert.deepEqual(offenders, [])
})

test('the web app has no Telegram variable: not in its source, its env example or its config', () => {
  const files = [...walk(join(root, 'apps/web/src')), ...walk(join(root, 'apps/web/test')).filter((f) => !f.endsWith('server-fn-guard.test.ts')), join(root, 'apps/web/.env.example'), join(root, 'apps/web/vite.config.ts')].filter((f) => existsSync(f))
  const offenders = files.filter((f) => /TELEGRAM_(BOT_TOKEN|ALLOWED_USER_IDS|MODE|API_BASE)/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f))
  assert.deepEqual(offenders, [])
})

test('no VITE_-prefixed Telegram variable exists anywhere', () => {
  const offenders = [...walk(join(root, 'apps')), ...walk(join(root, 'packages')), join(root, 'compose.yaml')].filter((f) => existsSync(f) && SOURCE.test(f) && !f.endsWith('telegram-guard.test.ts') && /VITE_TELEGRAM/.test(readFileSync(f, 'utf8')))
  assert.deepEqual(offenders, [])
})

test('redaction masks a bot token, also inside a /bot<token>/method path and a file URL', () => {
  const secret = FAKE_TOKEN.split(':')[1]!
  for (const text of [`token ${FAKE_TOKEN}`, `GET https://api.telegram.org/bot${FAKE_TOKEN}/getUpdates failed`, `/bot${FAKE_TOKEN}/sendMessage`, `file/bot${FAKE_TOKEN}/photos/a.jpg`, `x${FAKE_TOKEN}y`]) {
    const out = scrubText(text)
    assert.ok(!out.includes(secret) && !out.includes(FAKE_TOKEN), out)
  }
})
