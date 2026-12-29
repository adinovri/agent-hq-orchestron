import { describe, it, expect } from 'vitest'
import { remoteButtonTitle, remoteChip, remoteSwitch, type RemoteSession } from './remote-control'

const session = (over: Partial<RemoteSession> = {}): RemoteSession => ({
  agentType: 'claude', name: 'tax-report', status: 'idle', useTmux: true, metadata: {}, ...over,
})

describe('remoteSwitch', () => {
  it('is offered, off, on a named Claude session in tmux', () => {
    expect(remoteSwitch(session(), true)).toEqual({ show: true, on: false, blocked: null })
    expect(remoteSwitch(session({ useTmux: undefined }), true)).toMatchObject({ show: true })
  })

  it.each([true, false, null, undefined])('reads a stored %s', (remoteControl) => {
    expect(remoteSwitch(session({ remoteControl }), true)).toMatchObject({ on: remoteControl === true })
  })

  it.each<[string, Partial<RemoteSession>]>([
    ['a Codex session', { agentType: 'codex' }],
    ['a headless session', { useTmux: false }],
    ['a fork', { metadata: { forkedFrom: 'x' } }],
    ['a finished session', { status: 'succeeded' }],
  ])('is not offered on %s', (_, over) => {
    expect(remoteSwitch(session(over), true)).toEqual({ show: false })
  })

  it('is not offered while the server has it turned off', () => {
    expect(remoteSwitch(session({ remoteControl: true }), false)).toEqual({ show: false })
  })

  it('says what an unnamed session is missing', () => {
    const s = remoteSwitch(session({ name: undefined }), true)
    expect(s.show && remoteButtonTitle(s)).toContain('needs a session name')
  })
})

describe('remoteChip', () => {
  it('says nothing until there is an answer, or when it is off', () => {
    expect(remoteChip(undefined)).toBeNull()
    expect(remoteChip('off')).toBeNull()
  })

  it('tells a switch that is waiting from one that has taken effect', () => {
    expect(remoteChip('pending')!.label).toBe('remote: pending')
    expect(remoteChip('connected')!.label).toBe('remote')
    expect(remoteChip('failed')!.title).toContain('/remote-control')
  })
})
