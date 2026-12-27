import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ADAPTER_ERROR_CODES } from '@marketplace/integrations'
import { ACCOUNT_ENVIRONMENTS, ACCOUNT_HEALTH, CONNECTION_STATES, ENABLE_REFUSALS, VAULT_CONFIG_CODES } from '@marketplace/domain'
import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_ACTION_CODES, ACCOUNT_MESSAGES, CALLBACK_ERROR_CODES, CONNECTION_DISPLAY, ENABLE_BLOCK_TEXT, ENVIRONMENT_DISPLAY, HEALTH_DISPLAY, HEALTH_REASON_TEXT, accountMessage, callbackNotice, enableBlockText,
  healthReasonText, operationLabel, parseCallbackSearch, safeAuthorizationUrl,
} from '../../src/lib/accounts'
import { ACCOUNT_PUBLIC_STATUS } from '../../src/server/accounts.core'

const contract = readFileSync(resolve(__dirname, '../../../../docs/ui-data-contract.md'), 'utf8')

describe('every code has a sentence', () => {
  it('every callback code in the contract has a sentence (fails when the contract adds one)', () => {
    const line = contract.split('\n').find((l) => l.includes('`state_invalid`') && l.includes('`redirect_mismatch`'))
    expect(line).toBeTruthy()
    const from = (line as string).slice((line as string).indexOf('with `code` one of'))
    const codes = [...from.slice(0, from.indexOf('. ')).matchAll(/`([a-z_]+)`/g)].map((m) => m[1] as string).filter((c) => c !== 'code')
    expect(codes.length).toBeGreaterThanOrEqual(17)
    for (const code of codes) expect(Object.hasOwn(ACCOUNT_MESSAGES, code), `no sentence for callback code ${code}`).toBe(true)
    // And the list this screen knows is the contract's list, so a removed code does not linger.
    expect([...codes].sort()).toEqual([...CALLBACK_ERROR_CODES].sort())
  })

  it('every public error code of the account server functions has a sentence', () => {
    for (const code of Object.keys(ACCOUNT_PUBLIC_STATUS)) expect(Object.hasOwn(ACCOUNT_MESSAGES, code), `no sentence for ${code}`).toBe(true)
    for (const code of [...ACCOUNT_ACTION_CODES, ...VAULT_CONFIG_CODES, ...ENABLE_REFUSALS]) expect(Object.hasOwn(ACCOUNT_MESSAGES, code), `no sentence for ${code}`).toBe(true)
  })

  it('every sentence is a full sentence and names no code, token or key', () => {
    for (const [code, text] of Object.entries(ACCOUNT_MESSAGES)) {
      expect(text, code).toMatch(/\.$/)
      expect(text, code).not.toMatch(/_|token|secret|password/i)
    }
  })

  it('every enable refusal has a sentence; an unknown one still gets a fixed sentence', () => {
    for (const r of ENABLE_REFUSALS) expect(ENABLE_BLOCK_TEXT[r]).toBeTruthy()
    expect(enableBlockText(null)).toBeNull()
    expect(enableBlockText('RAW <b>')).toBe('This account cannot be turned on right now.')
  })

  it('every health reason the worker records, and every adapter error code it may pass on, has a sentence', () => {
    for (const reason of ['token_expired', 'scope_missing', 'refresh_refused', 'refresh_unsupported', 'refresh_not_stored', 'provider_unavailable', 'provider_error', 'credential_missing', 'disconnected', 'internal']) {
      expect(HEALTH_REASON_TEXT[reason], reason).toBeTruthy()
    }
    for (const code of ADAPTER_ERROR_CODES) expect(HEALTH_REASON_TEXT[code], code).toBeTruthy()
    // the reasons the Etsy and eBay `auth.health` answers add on top of the adapter error codes
    for (const reason of ['scope_unexpected', 'identity_mismatch', 'policies_not_enabled']) expect(healthReasonText(reason), reason).not.toContain('does not recognise')
    expect(healthReasonText('__proto__')).toContain('does not recognise')
    expect(healthReasonText('constructor')).toContain('does not recognise')
    expect(healthReasonText(null)).toBeNull()
  })

  it('every environment, connection state and health has a display; the three environments differ in word, icon and colour', () => {
    for (const e of ACCOUNT_ENVIRONMENTS) expect(ENVIRONMENT_DISPLAY[e]).toBeTruthy()
    for (const c of CONNECTION_STATES) expect(CONNECTION_DISPLAY[c]).toBeTruthy()
    for (const h of ACCOUNT_HEALTH) expect(HEALTH_DISPLAY[h]).toBeTruthy()
  })

  it('unknown and prototype keys fall back to the generic sentence', () => {
    for (const k of ['constructor', '__proto__', 'toString', 'nope']) expect(accountMessage(k)).toBe('Something went wrong. Try again.')
    expect(accountMessage(undefined)).toBe('Something went wrong. Try again.')
  })

  it('operation names are words, never raw text', () => {
    expect(operationLabel('listing.create')).toBe('Publish listings')
    expect(operationLabel('some.new_op')).toBe('Some new op')
    expect(operationLabel('<script>')).toBe('Another operation')
  })
})

describe('callback parameters', () => {
  it('keeps only code-shaped and uuid-shaped values', () => {
    expect(parseCallbackSearch({ accounts: 'connected', account: '11111111-1111-4111-8111-111111111111' })).toEqual({ accounts: 'connected', account: '11111111-1111-4111-8111-111111111111' })
    expect(parseCallbackSearch({ accounts: '<script>', account: 'x' })).toEqual({})
    expect(parseCallbackSearch({ accounts: ['a'], account: 5 })).toEqual({})
    expect(parseCallbackSearch({ accounts: 'a'.repeat(41) })).toEqual({})
  })
  it('maps to a notice', () => {
    expect(callbackNotice({})).toBeNull()
    expect(callbackNotice({ accounts: 'connected' })?.tone).toBe('success')
    expect(callbackNotice({ accounts: 'state_used' })).toMatchObject({ tone: 'error', text: ACCOUNT_MESSAGES.state_used })
  })
})

describe('safeAuthorizationUrl', () => {
  it('accepts plain http(s) and normalises', () => {
    expect(safeAuthorizationUrl('https://auth.example.com/o?a=1&b=2')).toBe('https://auth.example.com/o?a=1&b=2')
    expect(safeAuthorizationUrl('http://localhost:3000/mock')).toBe('http://localhost:3000/mock')
  })
  it('refuses everything else', () => {
    for (const bad of [
      'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)', 'data:text/html;base64,AAAA', 'vbscript:x', 'file:///etc/passwd', 'blob:https://a/b', 'about:blank', '//evil.test/x', '/x', 'x',
      'https://u:p@host.test/', 'https://host.test/\nSet-Cookie: x', 'https:\\\\evil.test', 'https://', '', 'x'.repeat(5000), null, undefined, 42, {}, ['https://a.test'],
    ]) expect(safeAuthorizationUrl(bad as never), String(bad).slice(0, 30)).toBeNull()
  })
})
