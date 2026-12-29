import { describe, it, expect } from 'vitest'
import {
  buildSessionName, isSessionId, sessionNameKey, sessionNameLookupKeys, ConfigSchema,
} from '@agent-hq-orchestron/shared'

describe('buildSessionName', () => {
  it('keeps the spelling and turns spaces into dashes', () => {
    expect(buildSessionName('  Tax  Report_v2 ')).toEqual({ ok: true, name: 'Tax-Report_v2' })
  })

  it('puts the instance label in front, once', () => {
    expect(buildSessionName('report', 'vps')).toEqual({ ok: true, name: 'vps-report' })
    expect(buildSessionName('VPS report', 'vps')).toEqual({ ok: true, name: 'VPS-report' })
  })

  it.each([
    ['', 'empty'], ['a', 'too short'], ['-x', 'reads as a flag'], ['9lives', 'starts with a digit'],
    ['a/b', 'path separator'], ['a?b', 'query'], ['adopt', 'reserved'], ['Import', 'reserved, any case'],
    ['aaaaaaaa-0000-4000-8000-000000000001', 'looks like an id'], ['x'.repeat(49), 'too long'],
  ])('refuses %j (%s)', (raw) => {
    expect(buildSessionName(raw).ok).toBe(false)
  })

  it('counts the label toward the length limit', () => {
    expect(buildSessionName('x'.repeat(46)).ok).toBe(true)
    expect(buildSessionName('x'.repeat(46), 'vps').ok).toBe(false)
  })
})

describe('name comparison', () => {
  it('treats spellings that sound alike as one name', () => {
    const key = sessionNameKey('Tax Report')
    for (const same of ['tax-report', 'TAX_REPORT', 'tax - report']) expect(sessionNameKey(same)).toBe(key)
  })

  it('looks for the name as given before trying it with the label', () => {
    expect(sessionNameLookupKeys('Report', 'vps')).toEqual(['report', 'vps-report'])
    expect(sessionNameLookupKeys('Report')).toEqual(['report'])
  })

  it('tells ids from names', () => {
    expect(isSessionId('eeeeeeee-0000-0000-0000-000000000001')).toBe(true)
    expect(isSessionId('eeeeeeee')).toBe(false)
  })
})

describe('instanceLabel config', () => {
  const base = { dataDir: '/tmp/x', maxConcurrent: 1 }
  it('is optional, and refuses a label with a separator in it', () => {
    expect(ConfigSchema.parse(base).instanceLabel).toBeUndefined()
    expect(ConfigSchema.parse({ ...base, instanceLabel: 'vps' }).instanceLabel).toBe('vps')
    expect(ConfigSchema.safeParse({ ...base, instanceLabel: 'my-vps' }).success).toBe(false)
  })
})
