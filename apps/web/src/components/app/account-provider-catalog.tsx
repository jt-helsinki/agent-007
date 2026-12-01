import { Badge } from '@/components/base/badges/badges'
import { accountMessage, authMethodLabel, modeLabel, operationLabels } from '@/lib/accounts'
import type { ProviderDto } from '@/server/account-dto'
import { EnvironmentBadge } from './account-badges'

/** One card per registered marketplace (from the server's catalog; none is named in this code). A provider that cannot be connected says why, in words. */
export function ProviderCard({ provider }: { provider: ProviderDto }) {
  const actions = operationLabels(provider.capabilities.operations.filter((o) => !o.startsWith('auth.')))
  return (
    <li className="rounded-xl border border-secondary bg-primary p-4">
      <article aria-label={provider.displayName} className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h4 className="text-md font-semibold text-primary [overflow-wrap:anywhere]">{provider.displayName}</h4>
          <Badge type="pill-color" size="sm" color={provider.connectable ? 'success' : 'gray'} className="whitespace-nowrap">{provider.connectable ? 'Can be connected' : 'Cannot be connected'}</Badge>
        </div>
        {provider.description && <p className="text-sm text-tertiary">{provider.description}</p>}
        {!provider.connectable && <p className="text-sm text-secondary">{accountMessage('provider_not_connectable')}</p>}
        <dl className="space-y-2 text-sm">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
            <dt className="font-medium text-secondary sm:w-40 sm:shrink-0">Connection method</dt>
            <dd className="text-tertiary">{[...new Set(provider.authMethods.map(authMethodLabel))].join(', ') || 'None declared'}</dd>
          </div>
          <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
            <dt className="font-medium text-secondary sm:w-40 sm:shrink-0">Environments</dt>
            <dd className="flex flex-wrap gap-2">{provider.environments.length > 0 ? provider.environments.map((e) => <EnvironmentBadge key={e} environment={e} />) : <span className="text-tertiary">None declared</span>}</dd>
          </div>
          <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
            <dt className="font-medium text-secondary sm:w-40 sm:shrink-0">Supported actions</dt>
            <dd className="text-tertiary">
              {actions.length > 0 ? actions.join(', ') : 'None declared'}.
              {provider.capabilities.listingModes.length > 0 ? ` Listing modes: ${provider.capabilities.listingModes.map(modeLabel).join(', ')}.` : ''}
              {provider.capabilities.inventoryUpdate ? ' Stock updates.' : ''}
              {provider.capabilities.ordersPolling ? ' Orders can be read.' : ''}
            </dd>
          </div>
          {provider.regions.length > 0 && (
            <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
              <dt className="font-medium text-secondary sm:w-40 sm:shrink-0">Regions</dt>
              <dd className="text-tertiary">{provider.regions.join(', ')}{provider.requiresRegion ? ' (you must choose one)' : ''}</dd>
            </div>
          )}
        </dl>
      </article>
    </li>
  )
}
