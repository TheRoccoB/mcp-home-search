import { describe, expect, it } from 'vitest'
import { isAllowedEmail, isAllowedRedirectUri, MailBudget, maskEmail } from '../../../src/auth/index.js'

describe('MailBudget', () => {
  it('caps per day, per address and per IP, and resets at UTC midnight', () => {
    let now = Date.UTC(2026, 0, 1, 23, 0)
    const budget = new MailBudget({ daily: 3, perAddress: 2, perIp: 2 }, () => now)
    expect(budget.take('a@example.com', '1.1.1.1')).toEqual({ ok: true })
    expect(budget.take('A@Example.com', '2.2.2.2')).toEqual({ ok: true })
    expect(budget.take('a@example.com', '3.3.3.3')).toEqual({ ok: false, refusal: 'address' })
    expect(budget.take('b@example.com', '1.1.1.1')).toEqual({ ok: true })
    expect(budget.take('c@example.com', '4.4.4.4')).toEqual({ ok: false, refusal: 'daily' })
    expect(budget.snapshot()).toEqual({ sent: 3, cap: 3 })
    now = Date.UTC(2026, 0, 2, 0, 1)
    expect(budget.snapshot()).toEqual({ sent: 0, cap: 3 })
    expect(budget.take('a@example.com', '1.1.1.1')).toEqual({ ok: true })
    expect(budget.take('d@example.com', '1.1.1.1')).toEqual({ ok: true })
    expect(budget.take('e@example.com', '1.1.1.1')).toEqual({ ok: false, refusal: 'ip' })
  })

  it('sends nothing with a cap of 0', () => {
    const budget = new MailBudget({ daily: 0, perAddress: 5, perIp: 5 })
    expect(budget.take('a@example.com', '1.1.1.1').ok).toBe(false)
  })
})

describe('allowlist', () => {
  const list = ['casey@example.com', 'robin@example.com']
  it('matches exact addresses only, ignoring case and spaces', () => {
    expect(isAllowedEmail(' Casey@Example.COM ', list)).toBe(true)
    expect(isAllowedEmail('casey@example.com.evil.test', list)).toBe(false)
    expect(isAllowedEmail('xcasey@example.com', list)).toBe(false)
    expect(isAllowedEmail('anyone@example.com', list)).toBe(false)
    expect(isAllowedEmail('', list)).toBe(false)
    expect(isAllowedEmail(undefined, list)).toBe(false)
    expect(isAllowedEmail('casey@example.com', [])).toBe(false)
  })
  it('masks addresses for the log', () => {
    expect(maskEmail('Casey@Example.com')).toBe('ca***@example.com')
  })
})

describe('redirect URIs', () => {
  it('accepts the known connector callbacks and loopback', () => {
    for (const uri of [
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector/oauth/abc_123-XY',
      'https://claude.ai/api/mcp/auth_callback',
      'http://localhost:3118/callback',
      'http://127.0.0.1:9/callback'
    ]) expect(isAllowedRedirectUri(uri), uri).toBe(true)
  })
  it('refuses everything else', () => {
    for (const uri of [
      'https://evil.example.com/callback',
      'http://chatgpt.com/connector_platform_oauth_redirect',
      'https://chatgpt.com.evil.example.com/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector_platform_oauth_redirect?x=1',
      'https://chatgpt.com/connector/oauth/a/b',
      'https://user:pw@claude.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback#frag',
      'http://192.168.1.5/callback',
      'not a url'
    ]) expect(isAllowedRedirectUri(uri), uri).toBe(false)
  })
})
