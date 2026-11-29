import { VALUE_LISTS } from '@marketplace/domain'
import { afterAll, describe, expect, it } from 'vitest'
import { openDb } from './helpers.ts'

const { pool, close } = openDb()
afterAll(close)

// Every closed list of @marketplace/domain and where the migrated database spells it out. Editing a tuple without a migration (or
// a migration without the tuple) makes one of these fail.
const ENUMS: Record<string, keyof typeof VALUE_LISTS> = {
  product_status: 'PRODUCT_STATUSES',
  listing_desired_state: 'LISTING_DESIRED_STATES',
  listing_observed_state: 'LISTING_OBSERVED_STATES',
  listing_operation_state: 'LISTING_OPERATION_STATES',
}
const CHECKS: Record<string, keyof typeof VALUE_LISTS> = {
  memberships_role_valid: 'MEMBERSHIP_ROLES',
  products_review_status_valid: 'REVIEW_STATUSES',
  product_images_upload_state_valid: 'UPLOAD_STATES',
  product_images_media_kind_valid: 'MEDIA_KINDS',
  ai_generations_status_valid: 'AI_STATUSES',
  incoming_events_status_valid: 'EVENT_STATUSES',
  customer_orders_payment_state_valid: 'PAYMENT_STATES',
  customer_orders_cancellation_state_valid: 'CANCELLATION_STATES',
  customer_orders_fulfilment_state_valid: 'FULFILMENT_STATES',
  order_conflicts_status_valid: 'CONFLICT_STATUSES',
  inventory_movements_reason_valid: 'MOVEMENT_REASONS',
  financial_entries_type_valid: 'FINANCIAL_ENTRY_TYPES',
  financial_entries_completeness_valid: 'COMPLETENESS',
  marketplace_accounts_environment_valid: 'ACCOUNT_ENVIRONMENTS',
  marketplace_accounts_health_valid: 'ACCOUNT_HEALTH',
  telegram_submissions_state_valid: 'SUBMISSION_STATES',
  telegram_files_download_state_valid: 'FILE_DOWNLOAD_STATES',
  operation_intents_status_valid: 'INTENT_STATUSES',
  job_records_status_valid: 'JOB_STATUSES',
  outbox_status_valid: 'OUTBOX_STATUSES',
  report_runs_status_valid: 'REPORT_RUN_STATUSES',
  audit_logs_actor_type_valid: 'ACTOR_TYPES',
  notifications_severity_valid: 'SEVERITIES',
  notifications_delivery_state_valid: 'DELIVERY_STATES',
}

const literals = (definition: string) => [...definition.matchAll(/'([^']*)'/g)].map((m) => m[1]!)

describe('value lists from @marketplace/domain match the migrated database', () => {
  it('covers every list of VALUE_LISTS exactly once', () => {
    const mapped = [...Object.values(ENUMS), ...Object.values(CHECKS)].sort()
    expect(mapped).toEqual(Object.keys(VALUE_LISTS).sort())
  })

  for (const [type, list] of Object.entries(ENUMS)) {
    it(`enum ${type} has exactly the labels of ${list}, in order`, async () => {
      const { rows } = await pool.query(
        `select e.enumlabel from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = $1 order by e.enumsortorder`,
        [type],
      )
      expect(rows.map((r) => r.enumlabel)).toEqual([...VALUE_LISTS[list]])
    })
  }

  for (const [constraint, list] of Object.entries(CHECKS)) {
    it(`CHECK ${constraint} allows exactly the values of ${list}`, async () => {
      const { rows } = await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = $1 and contype = 'c'`, [constraint])
      expect(rows, `constraint ${constraint} must exist once`).toHaveLength(1)
      expect(literals(String(rows[0].def))).toEqual([...VALUE_LISTS[list]])
    })
  }
})
