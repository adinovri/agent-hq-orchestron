import { describe, it, expect } from 'vitest'
import { matchesSearch, parentTooltip, sessionLabel } from './session-title'

const ID = 'aaaaaaaa-0000-4000-8000-000000000001'

describe('sessionLabel', () => {
  it('is the name, or the short id', () => {
    expect(sessionLabel({ id: ID, name: 'tax-report' })).toBe('tax-report')
    expect(sessionLabel({ id: ID })).toBe('aaaaaaaa')
  })
})

describe('parentTooltip', () => {
  it('names the parent and quotes the start of its prompt', () => {
    expect(parentTooltip(ID, { id: ID, name: 'tax-report', initialPrompt: 'sum it up' }))
      .toBe('Child of parent session tax-report (aaaaaaaa) — "sum it up"')
    expect(parentTooltip(ID, { id: ID, initialPrompt: 'x'.repeat(101) })).toBe(`Child of parent session aaaaaaaa — "${'x'.repeat(100)}…"`)
  })

  it('makes do with the id when the parent is not known', () => {
    expect(parentTooltip(ID)).toBe('Child of parent session aaaaaaaa')
  })
})

describe('matchesSearch', () => {
  const session = { id: ID, name: 'vps-tax_report', initialPrompt: 'Sum up the invoices' }

  it.each(['tax', 'TAX report', 'tax-report', 'vps tax report', 'invoices', 'aaaaaaaa'])('finds it by %j', (q) => {
    expect(matchesSearch(session, q)).toBe(true)
  })

  it.each(['zebra', 'report tax'])('does not find it by %j', (q) => {
    expect(matchesSearch(session, q)).toBe(false)
  })

  it('still works on a session without a name', () => {
    expect(matchesSearch({ id: ID, initialPrompt: 'hello' }, 'hel')).toBe(true)
    expect(matchesSearch({ id: ID, initialPrompt: 'hello' }, 'tax')).toBe(false)
  })
})
