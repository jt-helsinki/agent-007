import { AlertCircle, CheckCircle, Clock, ShoppingBag01 } from '@untitledui/icons'
import type { FC } from 'react'
import { Badge } from '@/components/base/badges/badges'
import type { ReviewStatus } from '@marketplace/domain'

// Status is always TEXT + ICON + COLOUR (docs/product-design.md §3): colour never carries the meaning alone.
type ProductStatus = 'UNLISTED' | 'LISTED' | 'SOLD'

const PRODUCT_STATUS: Record<ProductStatus, { label: string; color: 'gray' | 'success' | 'brand'; icon: FC<{ className?: string }> }> = {
  UNLISTED: { label: 'Unlisted', color: 'gray', icon: Clock },
  LISTED: { label: 'Listed', color: 'success', icon: CheckCircle },
  SOLD: { label: 'Sold', color: 'brand', icon: ShoppingBag01 },
}

export const productStatusLabel = (status: string): string => PRODUCT_STATUS[status as ProductStatus]?.label ?? status

export function ProductStatusBadge({ status }: { status: string }) {
  const config = PRODUCT_STATUS[status as ProductStatus] ?? { label: status, color: 'gray' as const, icon: AlertCircle }
  const Icon = config.icon
  return (
    <Badge type="pill-color" size="sm" color={config.color} className="gap-1 whitespace-nowrap">
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {config.label}
    </Badge>
  )
}

const REVIEW: Record<ReviewStatus, { label: string; color: 'gray' | 'warning' | 'success' }> = {
  draft: { label: 'Draft', color: 'gray' },
  needs_review: { label: 'Needs review', color: 'warning' },
  approved: { label: 'Approved', color: 'success' },
}

export function ReviewBadge({ status }: { status: string }) {
  const config = REVIEW[status as ReviewStatus] ?? { label: status, color: 'gray' as const }
  return (
    <Badge type="pill-color" size="sm" color={config.color} className="whitespace-nowrap">
      {config.label}
    </Badge>
  )
}
