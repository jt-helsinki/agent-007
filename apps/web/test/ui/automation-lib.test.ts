import { JOB_RETRY_REFUSALS, JOB_LEDGER_CODES, JOB_STATUSES, NOTIFICATION_KINDS, RECONCILE_RUN_CODES, RETRY_OUTCOMES, RETRY_REASON_CODES, DELIVERY_STATES, INTENT_STATUSES, SEVERITIES } from '@marketplace/domain'
import { TASK_NAMES, TASKS } from '@marketplace/db'
import { describe, expect, it } from 'vitest'
import {
  automationSearchSchema, compactAutomationSearch, hasTaskFilters, relativeSeconds, searchToAlertsInput, searchToJobsInput, withTaskFilters,
} from '../../src/lib/automation'
import {
  ALERT_KIND_LABEL, ATTENTION_TEXT, DELIVERY_DISPLAY, FILE_REASON_TEXT, INTENT_STATUS_DISPLAY, JOB_STATUS_DISPLAY, JOB_TYPE_LABEL, OUTCOME_LABEL, RATE_LIMIT_TEXT, REASON_TEXT, RECONCILE_CODE_TEXT,
  REPAIR_TEXT, RETRY_REFUSAL_TEXT, SEVERITY_LABEL, alertKindLabel, attentionText, auditActionLabel, deliveryDisplay, fileReasonText, intentDisplay, jobDisplay, jobTypeLabel, outcomeDisplay, rateLimitText,
  reasonText, reconcileDisplay, repairSummary, retryRefusalText,
} from '../../src/lib/automation-messages'
import { AUTOMATION_ATTENTION_CODES } from '../../src/server/automation-dto'
import { REPAIR_KINDS } from '../../src/server/automation-schemas'

describe('wording covers every code the server can send', () => {
  it('has a sentence for each retry reason and ledger code, outcome, refusal, status and kind', () => {
    for (const c of [...RETRY_REASON_CODES, ...JOB_LEDGER_CODES]) expect(REASON_TEXT[c], c).toBeTruthy()
    for (const c of RETRY_OUTCOMES) expect(OUTCOME_LABEL[c], c).toBeTruthy()
    for (const c of JOB_RETRY_REFUSALS) expect(RETRY_REFUSAL_TEXT[c], c).toBeTruthy()
    for (const c of JOB_STATUSES) expect(JOB_STATUS_DISPLAY[c], c).toBeTruthy()
    for (const c of INTENT_STATUSES) expect(INTENT_STATUS_DISPLAY[c], c).toBeTruthy()
    for (const c of NOTIFICATION_KINDS) expect(ALERT_KIND_LABEL[c], c).toBeTruthy()
    for (const c of DELIVERY_STATES) expect(DELIVERY_DISPLAY[c], c).toBeTruthy()
    for (const c of SEVERITIES) expect(SEVERITY_LABEL[c], c).toBeTruthy()
    for (const c of RECONCILE_RUN_CODES) expect(RECONCILE_CODE_TEXT[c], c).toBeTruthy()
    for (const c of AUTOMATION_ATTENTION_CODES) expect(ATTENTION_TEXT[c], c).toBeTruthy()
    for (const c of REPAIR_KINDS) expect(REPAIR_TEXT[c], c).toBeTruthy()
    for (const c of ['rate_limited', 'unavailable']) expect(RATE_LIMIT_TEXT[c], c).toBeTruthy()
  })
  it('labels every catalogue task a person can see (test aids excepted)', () => {
    for (const name of TASK_NAMES) {
      if ((TASKS[name] as { testOnly?: boolean }).testOnly) continue
      expect(JOB_TYPE_LABEL[name], name).toBeTruthy()
    }
  })
  it('never lets an unknown value read as a quiet state or show the raw code', () => {
    expect(jobTypeLabel('x.y')).toBe('Task not recognised')
    expect(jobDisplay({ status: 'nope', attempts: 0 })).toMatchObject({ tone: 'warning' })
    expect(jobDisplay({ status: 'nope', attempts: 0 }).label).not.toContain('nope')
    expect(intentDisplay('nope').tone).toBe('warning')
    expect(outcomeDisplay('nope').tone).toBe('warning')
    expect(deliveryDisplay('nope').tone).toBe('warning')
    expect(reconcileDisplay('nope').tone).toBe('warning')
    expect(reasonText('nope')).toMatch(/not confirmed/)
    expect(reasonText(null)).toMatch(/not confirmed/)
    expect(retryRefusalText('nope')).toBe('It cannot be retried from here.')
    expect(alertKindLabel('nope')).toBe('Alert not recognised')
    expect(fileReasonText('mystery')).toMatch(/not confirmed/)
    expect(rateLimitText('nope')).toMatch(/wait/)
    expect(attentionText('nope', 1).title).toBe('Something needs attention')
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(jobTypeLabel(key)).toBe('Task not recognised')
      expect(reasonText(key)).toMatch(/not confirmed/)
      expect(jobDisplay({ status: key, attempts: 0 }).tone).toBe('warning')
      expect(retryRefusalText(key)).toBe('It cannot be retried from here.')
    }
  })
  it('shows a waiting job that already failed an attempt as Retrying', () => {
    expect(jobDisplay({ status: 'queued', attempts: 0 }).label).toBe('Waiting')
    expect(jobDisplay({ status: 'queued', attempts: 2 }).label).toBe('Retrying')
    expect(jobDisplay({ status: 'failed', attempts: 3 }).label).toBe('Failed')
  })
  it('words file reasons, including the prefixed ones, and audit actions', () => {
    for (const c of Object.keys(FILE_REASON_TEXT)) expect(fileReasonText(c)).not.toMatch(/not confirmed/)
    expect(fileReasonText('retries_exhausted:timeout')).toMatch(/every attempt/)
    expect(fileReasonText('storage_full')).toMatch(/storage/)
    expect(fileReasonText(null)).toBe('No reason was recorded.')
    expect(auditActionLabel('automation.job.retry')).toBe('You retried a task')
    expect(auditActionLabel('some.new_action')).toBe('some.new_action')
    expect(auditActionLabel('Bad Text With Spaces')).toBe('Change recorded')
  })
  it('summarises repair counts in one sentence', () => {
    expect(repairSummary('job_ledger', { lost: 0, exhausted: 0 })).toBe('Nothing needed repair.')
    expect(repairSummary('job_ledger', { lost: 2, exhausted: 1, requeued: 0, adopted: 0 })).toBe('Repaired the record: 2 lost, 1 out of attempts, 0 put back in line, 0 adopted.')
    expect(repairSummary('media', { downloads: 1, derives: 2 })).toBe('Restarted 1 download and 2 photo tasks.')
    expect(repairSummary('notifications', { notifications: 1 })).toBe('Restarted 1 alert.')
    expect(repairSummary('other', { x: 1 })).toBe('Done.')
  })
})

describe('search state', () => {
  it('parses leniently: a bad value is dropped, not an error', () => {
    expect(automationSearchSchema.parse({ tab: 'nope', view: 'x', page: '0', corr: 'a b', type: 'DROP', account: 'x' })).toEqual({})
    expect(automationSearchSchema.parse({ tab: 'tasks', view: 'all', page: '3', corr: 'sale-1', type: 'listing.delist', aview: 'all', apage: 2 })).toEqual({ tab: 'tasks', view: 'all', page: 3, corr: 'sale-1', type: 'listing.delist', aview: 'all', apage: 2 })
  })
  it('compacts defaults away and resets the page on a filter change', () => {
    expect(compactAutomationSearch({ tab: 'status', view: 'attention', aview: 'attention', page: 1, apage: 1 })).toEqual({})
    expect(withTaskFilters({ tab: 'tasks', page: 4 }, { type: 'listing.delist' })).toEqual({ tab: 'tasks', type: 'listing.delist' })
    expect(hasTaskFilters({ tab: 'tasks' })).toBe(false)
    expect(hasTaskFilters({ corr: 'x' })).toBe(true)
  })
  it('maps the URL to the server inputs, defaulting to what needs a look', () => {
    expect(searchToJobsInput({})).toEqual({ view: 'attention', page: 1, pageSize: 25 })
    expect(searchToJobsInput({ view: 'all', type: 'listing.delist', account: 'a', corr: 'c', page: 2 })).toEqual({ view: 'all', jobType: 'listing.delist', accountId: 'a', correlationId: 'c', page: 2, pageSize: 25 })
    expect(searchToAlertsInput({})).toEqual({ view: 'attention', page: 1, pageSize: 25 })
    expect(searchToAlertsInput({ aview: 'all', apage: 3 })).toEqual({ view: 'all', page: 3, pageSize: 25 })
  })
  it('says how long ago or how soon', () => {
    expect(relativeSeconds(2)).toBe('now')
    expect(relativeSeconds(90)).toBe('in 1 minute')
    expect(relativeSeconds(-7200)).toBe('2 hours ago')
    expect(relativeSeconds(-86_400 * 3)).toBe('3 days ago')
    expect(relativeSeconds(30)).toBe('in 30 seconds')
  })
})
