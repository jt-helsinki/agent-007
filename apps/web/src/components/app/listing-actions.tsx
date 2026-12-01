import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/base/buttons/button'
import { LISTINGS_KEY, useListingsContext } from '@/hooks/use-listings'
import { reasonText } from '@/lib/listing-messages'
import { SELECT_MAX, selectionByAccount, toggleTarget, type Selection, type Target } from '@/lib/listings'
import { publicMessage } from '@/lib/messages'
import type { ListingCommand } from '@marketplace/domain'
import { ChannelPanel } from './channel-panel'
import { ListingCommandDialog } from './listing-command-dialog'
import type { MatrixActions } from './listing-matrix'
import { Notice } from './states'

/**
 * After a dialog or panel closes the focus must land somewhere. The browser returns it to the control that opened it; when that control is gone
 * (an approved cell has no Approve button, a cleared selection has no bulk bar) it would fall to the page, so go to the Channel settings button
 * of the listing the owner just worked on, else the main region.
 */
function restoreFocusTo(listingId: string | undefined) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const active = document.activeElement
    if (active && active !== document.body) return
    const own = listingId ? document.querySelector<HTMLElement>(`[data-channel-settings="${listingId.replace(/[^A-Za-z0-9-]/g, '')}"]`) : null
    ;(own ?? document.getElementById('main'))?.focus()
  }))
}

/**
 * The state behind every listing control on a screen: the explicit selection (a target is a listing on an account), the bulk bar, the
 * command dialog, the channel panel and "Prepare". Matrix, flat list, cards and the product tab all use it, so they behave the same.
 */
export function useListingActions(accountName: (accountId: string) => string): { actions: MatrixActions; overlays: ReactNode; bar: ReactNode; message: ReactNode; clear: () => void } {
  const { api, queryClient } = useListingsContext()
  const [selection, setSelection] = useState<Selection>(new Map())
  const [channel, setChannel] = useState<{ listingId: string; label: string } | null>(null)
  const [command, setCommand] = useState<{ command: ListingCommand; targets: Target[] } | null>(null)
  const [preparing, setPreparing] = useState<ReadonlySet<string>>(new Set())
  const [message, setMessage] = useState<{ tone: 'info' | 'warning'; title: string; text?: string } | null>(null)
  const preparingRef = useRef(new Set<string>())

  const onSelect = useCallback((target: Target, on: boolean) => setSelection((s) => (on && s.size >= SELECT_MAX && !s.has(target.listingId) ? s : toggleTarget(s, target, on))), [])
  const onSelectMany = useCallback((targets: Target[], on: boolean) => setSelection((s) => targets.reduce((acc, t) => (on && acc.size >= SELECT_MAX && !acc.has(t.listingId) ? acc : toggleTarget(acc, t, on)), s)), [])
  const onCommand = useCallback((c: ListingCommand, targets: Target[]) => setCommand({ command: c, targets }), [])
  const onOpenChannel = useCallback((t: Target) => setChannel({ listingId: t.listingId, label: t.label }), [])

  const onPrepare = useCallback(async (t: Target) => {
    const key = `${t.productId}:${t.accountId}`
    if (preparingRef.current.has(key)) return
    preparingRef.current.add(key)
    setPreparing(new Set(preparingRef.current))
    setMessage(null)
    try {
      const { results } = await api.prepare({ productId: t.productId, accountIds: [t.accountId] })
      const r = results[0]
      if (r && r.decision !== 'refused') setMessage({ tone: 'info', title: r.decision === 'created' ? 'Listing prepared' : 'Already prepared', text: `${t.label}. It is not published: approve its content, then publish.` })
      else setMessage({ tone: 'warning', title: 'Could not prepare the listing', text: `${t.label}. ${reasonText(r?.code ?? '')}` })
      void queryClient.invalidateQueries({ queryKey: LISTINGS_KEY })
    } catch (error) {
      setMessage({ tone: 'warning', title: 'Could not prepare the listing', text: `${t.label}. ${publicMessage(error)}` })
    } finally {
      preparingRef.current.delete(key)
      setPreparing(new Set(preparingRef.current))
    }
  }, [api, queryClient])

  const clear = useCallback(() => setSelection((s) => (s.size === 0 ? s : new Map())), [])
  const actions: MatrixActions = useMemo(() => ({
    selection, onSelect, onSelectMany, onOpenChannel, onCommand, onPrepare: (t) => void onPrepare(t), preparing: (p, a) => preparing.has(`${p}:${a}`),
  }), [selection, onSelect, onSelectMany, onOpenChannel, onCommand, onPrepare, preparing])

  const groups = selectionByAccount(selection, accountName)
  const targets = [...selection.values()]
  const bar = selection.size > 0 ? (
    <section aria-label="Selected listings" className="flex flex-col gap-3 rounded-xl border border-secondary bg-secondary p-3 sm:flex-row sm:items-center sm:justify-between">
      <p role="status" className="text-sm text-primary">
        <span className="font-semibold tabular-nums">{selection.size}</span> {selection.size === 1 ? 'listing' : 'listings'} selected
        <span className="text-tertiary"> ({groups.map((g) => `${g.count} on ${g.name}`).join(', ')})</span>
        {selection.size >= SELECT_MAX && <span className="text-tertiary">. At most {SELECT_MAX} at a time.</span>}
      </p>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Actions for the selected listings">
        <Button size="sm" color="secondary" onPress={() => onCommand('publish', targets)}>Publish selected</Button>
        <Button size="sm" color="secondary" onPress={() => onCommand('update', targets)}>Update selected</Button>
        <Button size="sm" color="secondary-destructive" onPress={() => onCommand('delist', targets)}>Delist selected</Button>
        <Button size="sm" color="link-gray" className="min-h-6" onPress={clear}>Clear selection</Button>
      </div>
    </section>
  ) : null

  const overlays = (
    <>
      {channel && <ChannelPanel key={channel.listingId} listingId={channel.listingId} label={channel.label} onClose={() => { setChannel(null); restoreFocusTo(channel.listingId) }} />}
      {command && <ListingCommandDialog key={`${command.command}:${command.targets.map((t) => t.listingId).join(',')}`} command={command.command} targets={command.targets} onClose={(sent) => { const first = command.targets[0]?.listingId; setCommand(null); if (sent) clear(); restoreFocusTo(first) }} />}
    </>
  )
  const note = message ? <Notice role="status" tone={message.tone} title={message.title}>{message.text}</Notice> : null
  return { actions, overlays, bar, message: note, clear }
}
