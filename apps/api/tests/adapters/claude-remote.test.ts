import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/adapters/tmux.js', () => ({
  newSession: vi.fn().mockResolvedValue(undefined),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn(),
  killSession: vi.fn().mockResolvedValue(undefined),
}))

import * as tmux from '../../src/adapters/tmux.js'
import { ClaudeAdapter } from '../../src/adapters/claude.js'
import type { SpawnConfig } from '@agent-hq-orchestron/shared'

const UUID = 'cccccccc-0000-4000-8000-000000000003'
const spawnCfg: SpawnConfig = { projectId: 'p', agentType: 'claude', initialPrompt: 'hi', workspace: '/tmp', name: 'vps-report' }
const on = { mode: 'on', settingsPath: '/data/s.json' } as const
const rc = { tmuxName: 'orchestron-cccccccc-rc', claudeUuid: UUID, jsonlPath: '' }
const plain = { ...rc, tmuxName: 'orchestron-cccccccc' }

const pane = (footer: string, above = '● Done.') => [
  above, '──────────────── vps-report ─', '❯\u00a0', '─────────────────────────────', `  ⏵⏵ bypass permissions on (shift+tab to cycle)${footer}`, '',
].join('\n')
const show = (text: string) => vi.mocked(tmux.capturePane).mockResolvedValue(text)
const launch = () => vi.mocked(tmux.newSession).mock.calls[0]!

beforeEach(() => { vi.resetAllMocks() })

describe('launching', () => {
  it('on: names the remote session, passes the settings, and marks the tmux session', async () => {
    const adapter = new ClaudeAdapter()
    const spawned = await adapter.spawn({ ...spawnCfg, remote: on })
    const argv = launch()[1]
    expect(argv[argv.indexOf('--remote-control') + 1]).toBe('vps-report')
    expect(argv[argv.indexOf('--settings') + 1]).toBe('/data/s.json')
    expect(launch()[4]).toMatchObject({ cols: 160 })
    expect(adapter.remote.launchedOn(spawned)).toBe(true)
    expect(adapter.remote.launchedOn(await adapter.resume(UUID, { workspace: '/tmp', name: 'vps-report', remote: on }))).toBe(true)
  })

  it('off: keeps a resumed conversation from reconnecting', async () => {
    const adapter = new ClaudeAdapter()
    const handle = await adapter.resume(UUID, { workspace: '/tmp', name: 'vps-report', remote: { mode: 'off' } })
    const argv = launch()[1]
    expect(argv).not.toContain('--remote-control')
    expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!)).toEqual({ disableRemoteControl: true })
    expect(adapter.remote.launchedOn(handle)).toBe(false)
  })

  it('untouched: says nothing about it', async () => {
    await new ClaudeAdapter().spawn(spawnCfg)
    expect(launch()[1]).not.toContain('--settings')
    expect(launch()).toHaveLength(4)
  })
})

describe('the first-use approval', () => {
  const dialog = 'Enable Remote Control?\n\n ❯ 1. Enable Remote Control\n   2. Never mind\n\n Enter to confirm · Esc to cancel'

  it('is never answered: the process is stopped and the error says what to do', async () => {
    show(dialog)
    await expect(new ClaudeAdapter().waitTuiReady(rc, 2_000)).rejects.toThrow('claude --remote-control')
    expect(tmux.sendKeys).not.toHaveBeenCalled()
    expect(tmux.killSession).toHaveBeenCalledWith(rc.tmuxName)
  })

  it('is not seen in a conversation that merely talks about it', async () => {
    show(pane('', '● Choose Enable Remote Control in the dialog, or Never mind to skip it.'))
    await expect(new ClaudeAdapter().waitTuiReady(rc, 2_000)).resolves.toBeUndefined()
  })
})

describe('connection state', () => {
  it.each([
    ['  · /rc', 'connected'], ['  · /rc active', 'connected'], ['  · /rc failed', 'failed'],
    ['  · /rc reconnecting', 'connecting'], ['', 'unknown'],
  ])('footer %j reads %s', async (footer, state) => {
    show(pane(footer))
    expect(await new ClaudeAdapter().remote.state(rc)).toBe(state)
  })

  it('ignores /rc in the conversation or the input box', async () => {
    show(pane('', '● Type /rc to connect.').replace('❯\u00a0', '❯\u00a0/rc'))
    expect(await new ClaudeAdapter().remote.state(rc)).toBe('unknown')
  })
})

describe('atRest', () => {
  it.each([
    ['an empty prompt', pane(''), true],
    ['a running turn', pane(' · esc to interrupt'), false],
    ['a question on screen', '❯ 1. Yes\n  2. No\n\nEsc to cancel', false],
  ])('%s', async (_, text, expected) => {
    show(text)
    expect(await new ClaudeAdapter().remote.atRest(plain)).toBe(expected)
  })
})
