import { describe, it, expect } from 'vitest'
import { canRename, renameNotice } from './rename-session'

describe('canRename', () => {
  it.each([
    ['tax-report', 'taxes', true],
    ['tax-report', 'Tax-Report', true],
    [undefined, 'taxes', true],
    ['tax-report', ' tax-report ', false],
    ['tax-report', '  ', false],
    [undefined, '', false],
  ])('from %j to %j: %s', (current, typed, expected) => {
    expect(canRename(current, typed)).toBe(expected)
  })
})

describe('renameNotice', () => {
  it('says nothing when Claude has the name too', () => {
    expect(renameNotice({ name: 'taxes' })).toBeNull()
  })

  it('says when Claude will only take it later, with the name as stored', () => {
    const notice = renameNotice({ name: 'lab-taxes', renamePending: true })
    expect(notice!.text).toContain('lab-taxes')
    expect(notice!.detail).toContain('next reopened')
  })
})
