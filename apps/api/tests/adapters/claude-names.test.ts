import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/adapters/tmux.js', () => ({
  newSession: vi.fn().mockResolvedValue(undefined),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn(),
  pasteText: vi.fn().mockResolvedValue(undefined),
  typeText: vi.fn().mockResolvedValue(undefined),
  backspace: vi.fn().mockResolvedValue(undefined),
  killSession: vi.fn().mockResolvedValue(undefined),
}))

import * as tmux from '../../src/adapters/tmux.js'
import { ClaudeAdapter, buildHeadlessArgv } from '../../src/adapters/claude.js'
import type { SpawnConfig } from '@agent-hq-orchestron/shared'

const UUID = '11111111-2222-3333-4444-555555555555'
const handle = { tmuxName: 't1', claudeUuid: UUID, jsonlPath: '/tmp/x.jsonl' }
const spawnCfg: SpawnConfig = { projectId: 'p', agentType: 'claude', initialPrompt: 'hi', workspace: '/tmp' }

/** A pane as Claude Code 2.1.358 draws it, with `input` in the prompt box. */
const pane = (input: string, above = '● MOCK-REPLY') => [
  above, '──────────── old-name ─', `❯\u00a0${input}`, '───────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '',
].join('\n')

const argvOf = () => vi.mocked(tmux.newSession).mock.calls[0]![1]

beforeEach(() => {
  vi.resetAllMocks()
})

describe('--name', () => {
  it('goes on a tmux spawn and a tmux resume', async () => {
    const adapter = new ClaudeAdapter()
    await adapter.spawn({ ...spawnCfg, name: 'vps-report' })
    expect(argvOf()).toEqual(expect.arrayContaining(['--name', 'vps-report']))
    vi.mocked(tmux.newSession).mockClear()
    await adapter.resume(UUID, { workspace: '/tmp', name: 'vps-report' })
    const argv = argvOf()
    expect(argv[argv.indexOf('--name') + 1]).toBe('vps-report')
  })

  it('goes before the prompt separator on a headless turn', () => {
    const argv = buildHeadlessArgv({ prompt: 'hi', name: 'vps-report', sessionMode: { type: 'resume', uuid: UUID } })
    expect(argv.indexOf('--name')).toBeLessThan(argv.indexOf('--'))
  })

  it('is absent for an unnamed session', async () => {
    await new ClaudeAdapter().spawn(spawnCfg)
    expect(argvOf()).not.toContain('--name')
    expect(buildHeadlessArgv({ prompt: 'hi', sessionMode: { type: 'new', uuid: UUID } })).not.toContain('--name')
  })
})

describe('rename of a live session', () => {
  it('types the command and presses Enter once it is alone on the input line', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValueOnce(pane('')).mockResolvedValueOnce(pane('/rename vps-new')).mockResolvedValue(pane(''))
    expect(await new ClaudeAdapter().rename(handle, 'vps-new')).toBe(true)
    expect(tmux.pasteText).toHaveBeenCalledWith('t1', '/rename vps-new')
    expect(tmux.sendKeys).toHaveBeenCalledWith('t1', 'Enter')
    expect(tmux.backspace).not.toHaveBeenCalled()
  })

  it.each([
    ['in the middle of a turn', ''],
    ['with a prompt in the queue', 'Press up to edit queued messages'],
  ])('works %s', async (_, input) => {
    // No mode bar below the input line then, and the conversation may be about dialogs.
    const working = (text: string) => [
      '● Press Esc to cancel, or pick\n  ❯ 1. Yes', '✽ Stewing… (4s · ↓ 15 tokens)',
      '──────────── old-name ─', `❯\u00a0${text}`, '───────────────────────', '', '',
    ].join('\n')
    vi.mocked(tmux.capturePane).mockResolvedValueOnce(working(input)).mockResolvedValueOnce(working('/rename vps-new')).mockResolvedValue(working(input))
    expect(await new ClaudeAdapter().rename(handle, 'vps-new')).toBe(true)
    expect(tmux.sendKeys).toHaveBeenCalledWith('t1', 'Enter')
  })

  it('takes a command back that Claude does not take', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValueOnce(pane('')).mockResolvedValue(pane('/rename vps-new'))
    expect(await new ClaudeAdapter().rename(handle, 'vps-new')).toBe(false)
    expect(tmux.backspace).toHaveBeenCalledWith('t1', '/rename vps-new'.length)
  })

  it('takes its text back and submits nothing when someone has a draft there', async () => {
    // The echo of an earlier, identical rename is still on screen.
    const echo = '❯\u00a0/rename vps-new'
    vi.mocked(tmux.capturePane).mockResolvedValueOnce(pane('half a draft', echo)).mockResolvedValue(pane('half a draft/rename vps-new', echo))
    expect(await new ClaudeAdapter().rename(handle, 'vps-new')).toBe(false)
    expect(tmux.sendKeys).not.toHaveBeenCalled()
    expect(tmux.backspace).toHaveBeenCalledWith('t1', '/rename vps-new'.length)
  })

  it('types nothing into a dialog', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue('Do you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel')
    expect(await new ClaudeAdapter().rename(handle, 'vps-2')).toBe(false)
    expect(tmux.pasteText).not.toHaveBeenCalled()
  })

  it('does not mix with a prompt being sent at the same moment', async () => {
    const order: string[] = []
    vi.mocked(tmux.typeText).mockImplementation(async () => { order.push('prompt') })
    vi.mocked(tmux.pasteText).mockImplementation(async () => { order.push('rename') })
    vi.mocked(tmux.sendKeys).mockImplementation(async () => { order.push('enter') })
    vi.mocked(tmux.capturePane).mockImplementation(async () => pane(order.at(-1) === 'rename' ? '/rename vps-new' : 'go'))
    const adapter = new ClaudeAdapter()
    await Promise.all([adapter.sendPrompt(handle, 'go'), adapter.rename(handle, 'vps-new')])
    expect(order).toEqual(['prompt', 'enter', 'rename', 'enter'])
  })
})
