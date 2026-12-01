import { useId, useMemo, useState } from 'react'
import { Heading } from 'react-aria-components'
import { Dialog, Modal, ModalOverlay } from '@/components/application/modals/modal'
import { Button } from '@/components/base/buttons/button'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import { Input } from '@/components/base/input/input'
import { RadioButton, RadioGroup } from '@/components/base/radio-buttons/radio-buttons'
import { useAccountsContext } from '@/hooks/use-accounts'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { accountMessage, environmentDisplay, NEW_ACCOUNT_NOTE, safeAuthorizationUrl } from '@/lib/accounts'
import { errorCode, publicMessage } from '@/lib/messages'
import type { AccountDto, ProviderDto } from '@/server/account-dto'
import { ACCOUNT_LABEL_MAX } from '@marketplace/domain'
import { SelectField } from './form-fields'
import { EnvironmentBadge } from './account-badges'
import { Notice } from './states'

type Env = 'mock' | 'sandbox' | 'production'
const isEnv = (v: string): v is Env => v === 'mock' || v === 'sandbox' || v === 'production'

/**
 * Connect a marketplace (or reconnect one account). The environment is the owner's explicit choice and is never preselected; Live needs its own
 * confirmation. On success the browser leaves for the marketplace: only a plain http(s) address is ever opened, and it is neither shown nor logged.
 * Mounted only while open, so its unsaved-input guard exists only then.
 */
export function AddAccountDialog({ providers, reconnect, onClose }: { providers: ProviderDto[]; reconnect: AccountDto | null; onClose: () => void }) {
  const { api, navigate } = useAccountsContext()
  const ids = useId()
  const connectable = useMemo(() => providers.filter((p) => p.connectable), [providers])
  const reconnectProvider = reconnect ? providers.find((p) => p.key === reconnect.providerKey) ?? null : null

  const [providerKey, setProviderKey] = useState(reconnect?.providerKey ?? '')
  const [environment, setEnvironment] = useState<string>(reconnect?.environment ?? '')
  const [liveAck, setLiveAck] = useState(false)
  const [region, setRegion] = useState(reconnect?.region ?? '')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [triedSubmit, setTriedSubmit] = useState(false)

  const provider = reconnect ? reconnectProvider : connectable.find((p) => p.key === providerKey) ?? null
  const dirty = !reconnect && !leaving && (providerKey !== '' || environment !== '' || label.trim() !== '' || region !== '')
  const guard = useUnsavedGuard(dirty, { title: 'Discard this connection?', confirmLabel: 'Discard and leave', body: <p>You started adding a marketplace account. Nothing is saved until you finish at the marketplace.</p> })

  const needsRegion = Boolean(provider && provider.regions.length > 0)
  const problems: Record<string, string> = {}
  if (!reconnect && !provider) problems.provider = 'Choose a marketplace.'
  if (provider && !environment) problems.environment = 'Choose an environment. It is never picked for you.'
  if (provider && environment === 'production' && !liveAck) problems.live = 'Confirm that this is your real, live account.'
  if (provider?.requiresRegion && !region) problems.region = accountMessage('region_required')

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy || leaving) return
    setTriedSubmit(true)
    setError(undefined)
    if (Object.keys(problems).length > 0 || !provider || !isEnv(environment)) return
    setBusy(true)
    try {
      const result = await api.begin({
        providerKey: provider.key, environment,
        ...(region ? { region } : {}),
        ...(!reconnect && label.trim() ? { label: label.trim() } : {}),
        ...(reconnect ? { reconnectAccountId: reconnect.id } : {}),
      })
      const url = safeAuthorizationUrl(result?.authorizationUrl)
      if (!url) {
        setError('The marketplace sent back an address that is not safe to open, so nothing was opened. Try again, and report this if it keeps happening.')
        return
      }
      guard.bypass()
      setLeaving(true)
      ;(navigate ?? ((u: string) => window.location.assign(u)))(url)
    } catch (e) {
      setError(errorCode(e) ? accountMessage(errorCode(e)) : publicMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const shown = (key: string) => (triedSubmit ? problems[key] : undefined)
  const title = reconnect ? `Reconnect ${reconnect.label}` : 'Add a marketplace account'

  return (
    <>
      <ModalOverlay isOpen onOpenChange={(open) => { if (!open && !busy && !leaving) onClose() }} isDismissable={false} isKeyboardDismissDisabled={busy || leaving}>
        <Modal className="max-w-lg">
          <Dialog aria-label={title}>
            {({ close }) => (
              <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4 p-6">
                <Heading slot="title" className="text-lg font-semibold text-primary">{title}</Heading>
                <Notice>{NEW_ACCOUNT_NOTE}</Notice>

                {reconnect ? (
                  <div className="space-y-2 text-sm text-secondary">
                    <p>Sign in again at the marketplace to restore access. It must be the same marketplace account as before; the label, the on/off setting and the listings are kept.</p>
                    <p className="flex flex-wrap items-center gap-2">
                      <span>{reconnect.providerName ?? reconnect.providerKey}</span>
                      <EnvironmentBadge environment={reconnect.environment} />
                    </p>
                    {!reconnectProvider && <p role="alert" className="text-error-primary">{accountMessage('provider_not_found')}</p>}
                  </div>
                ) : (
                  <>
                    <SelectField
                      label="Marketplace"
                      isRequired
                      value={providerKey}
                      onChange={(e) => { setProviderKey(e.target.value); setEnvironment(''); setLiveAck(false); setRegion('') }}
                      options={[{ value: '', label: 'Choose a marketplace' }, ...connectable.map((p) => ({ value: p.key, label: p.displayName }))]}
                      error={shown('provider')}
                      disabled={busy || leaving}
                    />
                    <RadioGroup
                      size="md"
                      aria-labelledby={`${ids}-env`}
                      value={environment}
                      onChange={(v) => { setEnvironment(v); setLiveAck(false) }}
                      isDisabled={!provider || busy || leaving}
                      className="gap-3"
                    >
                      <span id={`${ids}-env`} className="text-sm font-medium text-secondary">Environment<span aria-hidden="true" className="text-brand-tertiary"> *</span></span>
                      {(provider?.environments ?? []).map((env) => {
                        const d = environmentDisplay(env)
                        return <RadioButton key={env} value={env} label={d.label} hint={d.description} />
                      })}
                      {!provider && <p className="text-sm text-tertiary">Choose a marketplace to see its environments.</p>}
                      {shown('environment') && <p role="alert" className="text-sm text-error-primary">{problems.environment}</p>}
                    </RadioGroup>
                    {environment === 'production' && (
                      <div className="rounded-lg border border-secondary bg-warning-primary p-3">
                        <Checkbox size="md" isSelected={liveAck} onChange={setLiveAck} isDisabled={busy || leaving} label="This is my real, live marketplace account. Listings I publish through it are public and real buyers can buy." />
                        {shown('live') && <p role="alert" className="mt-2 text-sm text-error-primary">{problems.live}</p>}
                      </div>
                    )}
                    {needsRegion && provider && (
                      <SelectField
                        label={provider.requiresRegion ? 'Region' : 'Region (optional)'}
                        isRequired={provider.requiresRegion}
                        value={region}
                        onChange={(e) => setRegion(e.target.value)}
                        options={[{ value: '', label: provider.requiresRegion ? 'Choose a region' : 'No region' }, ...provider.regions.map((r) => ({ value: r, label: r }))]}
                        error={shown('region')}
                        disabled={busy || leaving}
                      />
                    )}
                    <Input label="Label (optional)" value={label} onChange={setLabel} isReadOnly={busy || leaving} maxLength={ACCOUNT_LABEL_MAX} autoComplete="off" hint="A name to tell accounts apart. Leave empty to use the marketplace name and environment." />
                  </>
                )}

                {error && <p role="alert" className="text-sm text-error-primary">{error}</p>}
                {leaving && <p role="status" className="text-sm text-secondary">Opening the marketplace to finish the connection…</p>}

                <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                  <Button color="secondary" size="md" onPress={close} isDisabled={busy || leaving}>Cancel</Button>
                  <Button type="submit" size="md" isLoading={busy || leaving} showTextWhileLoading isDisabled={reconnect ? !reconnectProvider : false}>
                    {`Continue to ${provider ? provider.displayName : 'the marketplace'}`}
                  </Button>
                </div>
              </form>
            )}
          </Dialog>
        </Modal>
      </ModalOverlay>
      {guard.dialog}
    </>
  )
}
