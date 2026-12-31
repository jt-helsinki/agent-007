// Recovery commands (task H03), run by `scripts/recovery.sh` in a one-off worker container (`node dist/recovery.js <command>`), as the app role:
//   status            recovery mode and the resume checklist (counts and fixed words only: no id, name, title or provider text)
//   on                switches recovery mode on (idempotent: the first start time is kept)
//   restart           switches it on AND resets the start time to now: use it right after a restore (a backup taken while recovery was on carries the old start time)
//   fetch             queues the order poll (it starts from the stored watermark minus the overlap, so it reads everything since the backup) and a
//                     reconciliation for every connected account; the running worker does the work, `status` shows when it is done
//   resume --confirm  switches writes back on, ONLY when the checklist is complete; `--confirm` is the owner's typed confirmation and is never implied
// Exit codes: 0 done, 1 refused or failed, 2 usage.
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { describeError, getDb, marketplaceAccounts, readRecoveryMode, recoveryChecklist, requestReconcileRun, resumeRecovery, startRecoveryMode, workspaces, type Db } from '@marketplace/db'
import { requestOrdersPoll } from '../tasks/orders.ts'

const actor = { type: 'system' } as const
const out = (line: string) => console.log(line)

async function workspaceOf(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

async function printStatus(db: Db, workspaceId: string): Promise<boolean> {
  const list = await recoveryChecklist(db, workspaceId)
  out(`recovery mode: ${list.mode.active ? 'ON (external writes are off)' : 'off'}${list.mode.since ? `, since ${list.mode.since}` : ''}`)
  list.accounts.forEach((a, i) => out(`  account ${i + 1}/${list.accounts.length}: orders ${a.orders}, reconciliation ${a.reconcile}`))
  out(`  open reconciliation differences: ${list.openDifferences}`)
  out(list.ready ? 'checklist: complete, ready to resume' : `checklist: not complete (${list.blockers.join(', ') || 'none'})`)
  return list.ready
}

async function main(argv: string[]): Promise<number> {
  const [command, ...flags] = argv
  if (!command || !['status', 'on', 'restart', 'fetch', 'resume'].includes(command) || flags.some((f) => f !== '--confirm') || (flags.length > 0 && command !== 'resume')) {
    console.error('usage: recovery.js status | on | restart | fetch | resume --confirm')
    return 2
  }
  const db = getDb({ applicationName: 'recovery-cli', max: 2 })
  const workspaceId = await workspaceOf(db)
  if (!workspaceId) {
    out('no workspace yet: there is nothing to protect')
    return command === 'status' || command === 'on' || command === 'restart' ? 0 : 1
  }
  switch (command) {
    case 'status':
      await printStatus(db, workspaceId)
      return 0
    case 'on':
    case 'restart': {
      const r = await startRecoveryMode(db, { workspaceId, actor, restart: command === 'restart' })
      out(r.alreadyActive ? `recovery mode was already on (since ${r.since})` : `recovery mode is ON (since ${r.since}): external writes are off`)
      return 0
    }
    case 'fetch': {
      if (!(await readRecoveryMode(db, workspaceId)).active) {
        out('recovery mode is not on: nothing to fetch for. Run `on` first.')
        return 1
      }
      const accounts = await db.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.enabled, true), isNotNull(marketplaceAccounts.credentialRef), isNull(marketplaceAccounts.disconnectedAt)))
      for (const { id } of accounts) {
        await requestOrdersPoll(db, workspaceId, id)
        await requestReconcileRun(db, { workspaceId, accountId: id, actor })
      }
      out(`queued an order fetch and a reconciliation for ${accounts.length} account(s); the worker runs them. Check progress with \`status\`.`)
      return 0
    }
    default: {
      const r = await resumeRecovery(db, { workspaceId, actor, confirmed: flags.includes('--confirm') })
      if (r.ok) {
        out(`recovery mode is OFF (resumed ${r.resumedAt}): held commands now go out, one by one`)
        return 0
      }
      out(r.reason === 'not_confirmed' ? 'refused: add --confirm to say you have reviewed the restored data' : `refused: the checklist is not complete (${r.blockers.join(', ')})`)
      await printStatus(db, workspaceId)
      return 1
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    console.error(`recovery: failed: ${describeError(error, [process.env.DATABASE_URL ?? ''].filter(Boolean))}`)
    process.exit(1)
  },
)
