import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock tmux module before importing claude adapter
vi.mock('../src/adapters/tmux.js', () => ({
  newSession: vi.fn().mockResolvedValue(undefined),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn().mockResolvedValue('❯'),
  typeText: vi.fn().mockResolvedValue(undefined),
  backspace: vi.fn().mockResolvedValue(undefined),
  killSession: vi.fn().mockResolvedValue(undefined),
}))

import * as tmuxMock from '../src/adapters/tmux.js'
import { ClaudeAdapter, mangleCwd } from '../src/adapters/claude.js'

const claudeAdapter = new ClaudeAdapter()

const baseSpawnConfig = {
  projectId: 'proj-1',
  agentType: 'claude' as const,
  initialPrompt: 'hello',
  workspace: '/tmp/ws',
}

describe('claudeAdapter — argv builder', () => {
  it('spawn builds argv without -p or --print', async () => {
    await claudeAdapter.spawn(baseSpawnConfig)
    const [, argv] = (tmuxMock.newSession as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(argv).not.toContain('-p')
    expect(argv).not.toContain('--print')
  })

  it('spawn argv includes --permission-mode bypassPermissions', async () => {
    vi.clearAllMocks()
    await claudeAdapter.spawn(baseSpawnConfig)
    const [, argv] = (tmuxMock.newSession as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(argv).toContain('--permission-mode')
    expect(argv).toContain('bypassPermissions')
  })

  it('spawn argv includes --session-id (not --resume)', async () => {
    vi.clearAllMocks()
    await claudeAdapter.spawn(baseSpawnConfig)
    const [, argv] = (tmuxMock.newSession as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(argv).toContain('--session-id')
    expect(argv).not.toContain('--resume')
  })

  it('resume argv includes --resume (not --session-id)', async () => {
    vi.clearAllMocks()
    await claudeAdapter.resume('test-uuid-1234', { workspace: '/tmp/ws' })
    const [, argv] = (tmuxMock.newSession as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(argv).toContain('--resume')
    expect(argv).toContain('test-uuid-1234')
    expect(argv).not.toContain('--session-id')
  })

  it('spawn with model includes --model flag', async () => {
    vi.clearAllMocks()
    await claudeAdapter.spawn({ ...baseSpawnConfig, model: 'claude-opus-5' })
    const [, argv] = (tmuxMock.newSession as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(argv).toContain('--model')
    expect(argv).toContain('claude-opus-5')
  })
})

describe('claudeAdapter — tmux delegation', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sendPrompt types the prompt, then presses Enter', async () => {
    const handle = { tmuxName: 'test-session', claudeUuid: 'abc', jsonlPath: '/tmp/abc.jsonl' }
    await claudeAdapter.sendPrompt(handle, 'my prompt')
    expect(tmuxMock.typeText).toHaveBeenCalledWith('test-session', 'my prompt')
    expect(tmuxMock.sendKeys).toHaveBeenCalledWith('test-session', 'Enter')
  })

  it('sendPrompt presses Enter once, when the end of a long prompt shows', async () => {
    const pane = tmuxMock.capturePane as ReturnType<typeof vi.fn>
    pane.mockResolvedValueOnce('❯ first line\n').mockResolvedValue('❯ first line\n\n  the last line, wrapped by a narrow\n  pane\n──')
    const handle = { tmuxName: 'test-session', claudeUuid: 'abc', jsonlPath: '/tmp/abc.jsonl' }
    const start = Date.now()
    await claudeAdapter.sendPrompt(handle, 'first line\n\nthe last line, wrapped by a narrow pane\n')
    expect(Date.now() - start).toBeLessThan(2_000)
    // The last look is to see that Claude has taken it.
    expect(pane).toHaveBeenCalledTimes(3)
    expect(tmuxMock.sendKeys).toHaveBeenCalledTimes(1)
  })

  const rule = '─'.repeat(40)
  const at = { tmuxName: 't', claudeUuid: 'a', jsonlPath: '' }
  const panes = {
    dialog: `● ok\n▔▔▔▔▔▔▔▔▔▔▔▔\n  Settings  Status   Config   Usage   Stats\n\n  Estimated cost: $0\n\n  ←/→ to switch · esc to close`,
    // Taller than the pane: its hint is cut off.
    cutOff: `● ok\n▔▔▔▔▔▔▔▔▔▔▔▔\n  Settings  Status   Config   Usage   Stats\n\n  Last 24h · shares overlap`,
    question: `● Which one?\n${rule}\n❯ 1. This\n  2. That\n\nEnter to select · Esc to cancel`,
    atRest: `● ok\n${rule.slice(8)} report ─\n❯ \n${rule}\n  ⏵⏵ auto mode on (shift+tab to cycle)`,
    customStatusLine: `● Press "esc to close" to leave\n${rule}\n❯ \n${rule}\n  v1 | 50%`,
    working: `✻ Frosting…\n${rule}\n❯ Press up to edit queued messages\n${rule}\n  custom line`,
    draft: `${rule}\n❯ two\n  lines\n${rule}\n  custom line`,
  }
  const capture = tmuxMock.capturePane as ReturnType<typeof vi.fn>

  it.each([
    ['dialog', true], ['cutOff', true], ['question', true],
    ['atRest', false], ['customStatusLine', false], ['working', false], ['draft', false],
  ] as const)('dialogOpen on %s: %s', async (pane, open) => {
    capture.mockResolvedValue(panes[pane])
    expect(await claudeAdapter.dialogOpen(at)).toBe(open)
  })

  it('dialogOpen looks twice, in case the pane is being drawn', async () => {
    capture.mockResolvedValueOnce('').mockResolvedValue(panes.atRest)
    expect(await claudeAdapter.dialogOpen(at)).toBe(false)
  })

  it('closeDialog presses Esc until the input line is back, and not once more', async () => {
    let presses = 0
    capture.mockImplementation(async () => (presses < 2 ? panes.cutOff : panes.atRest))
    vi.mocked(tmuxMock.sendKeys).mockImplementation(async () => { presses += 1 })
    expect(await claudeAdapter.closeDialog(at)).toBe(true)
    expect(presses).toBe(2)
    vi.mocked(tmuxMock.sendKeys).mockResolvedValue(undefined)
  })

  it('closeDialog says so when it stays', async () => {
    capture.mockResolvedValue(panes.cutOff)
    expect(await claudeAdapter.closeDialog(at)).toBe(false)
  }, 10_000)

  it('waitTuiReady takes the input line for ready and presses nothing', async () => {
    capture.mockResolvedValue(panes.customStatusLine)
    await claudeAdapter.waitTuiReady(at, 2_000)
    expect(tmuxMock.sendKeys).not.toHaveBeenCalled()
    capture.mockResolvedValue('❯')
  })

  describe('interrupt', () => {
    const line = (text: string, above = '') => `${above}\n${rule.slice(8)} report ─\n❯ ${text}\n${rule}\n  custom line`
    const hint = line('Press up to edit queued messages')
    let presses: string[]
    /** A pane that shows `first`, `then` after an Esc, and `last` after one more key. */
    function pane(first: string, then: string, last = line(''), keys = 1) {
      presses = []
      capture.mockImplementation(async () => (presses.length === 0 ? first : presses.length <= keys ? then : last))
      vi.mocked(tmuxMock.sendKeys).mockImplementation(async (_, key) => { presses.push(key) })
      vi.mocked(tmuxMock.backspace).mockImplementation(async (_, n) => { presses.push(`${n} back`) })
    }

    it.each([
      ['a short prompt', 'slow one', line('slow one')],
      ['several lines that wrap', 'first\n\n  second is long', line('first\n\n    second is\n  long')],
      ['a folded one', 'say\n' + 'x\n'.repeat(90) + 'bye', line('say [Pasted text #2 +90 lines] bye')],
      ['one that does not fit', 'a\nb\nc', `─── ↑ 1 more ${rule}\n  b\n  c\n${rule}\n  custom line`],
      ['one that a low pane cuts off', 'a\nb\nc', `${rule}\n● ok\n─── ↑ 1 more ${rule}\n  b`],
    ])('clears the line when Claude puts back %s', async (_, prompt, putBack) => {
      pane(line(''), putBack, line(''), 2)
      await claudeAdapter.interrupt(at, prompt, false)
      expect(presses).toEqual(['Escape', 'Escape', 'Escape'])
    })

    it('knows a prompt that is not in the transcript yet', async () => {
      capture.mockResolvedValue(line('slow one'))
      await claudeAdapter.sendPrompt(at, 'slow one')
      pane(line(''), line('slow one'), line(''), 2)
      await claudeAdapter.interrupt(at, 'an older one', false)
      expect(presses).toEqual(['Escape', 'Escape', 'Escape'])
    }, 10_000)

    it('knows a prompt that someone else typed from the screen', async () => {
      const above = '● ok\n❯ typed by\n\n  hand\n✶ Musing… (running UserPromptSubmit hook · 0s)'
      pane(line('', above), line('typed by\n\n  hand'), line(''), 2)
      expect(await claudeAdapter.interrupt(at, null, false)).toBe(false)
      expect(presses).toEqual(['Escape', 'Escape', 'Escape'])
    })

    it('sees that there is one in the queue', async () => {
      pane(hint, line('slow one'))
      expect(await claudeAdapter.interrupt(at, 'slow one', false)).toBe(true)
      expect(presses).toEqual(['Escape', '7 back'])
    })

    it('takes only the prompt off when there is something before it', async () => {
      pane(line('my draft'), line('my draft\n  slow one'), line('my draft'))
      await claudeAdapter.interrupt(at, 'slow one', false)
      expect(presses).toEqual(['Escape', '7 back'])
    })

    it('does not press Esc again when the next turn has begun', async () => {
      pane(line(''), line('slow one'))
      expect(await claudeAdapter.interrupt(at, 'slow one', true)).toBe(true)
      expect(presses).toEqual(['Escape', '7 back'])
    })

    it.each([
      ['what someone was writing', line('slow'), line('slow', '∷ Interrupted · What now?')],
      ['what someone writes now', line(''), line('something else')],
      ['an empty line', line('', '● ok'), line('', '∷ Interrupted · What now?')],
      ['a dialog', line(''), panes.cutOff],
      ['a pane where nothing happens', line(''), line('')],
    ])('leaves %s alone', async (_, first, then) => {
      pane(first, then)
      await claudeAdapter.interrupt(at, 'slow one', false)
      expect(presses).toEqual(['Escape'])
    }, 10_000)

    it('waits for a Claude that is slow to react', async () => {
      pane(line(''), line('slow one'), line(''), 2)
      const later = Date.now() + 2_000
      const shown = capture.getMockImplementation()!
      capture.mockImplementation(async () => (Date.now() < later ? line('') : shown()))
      await claudeAdapter.interrupt(at, 'slow one', false)
      expect(presses).toEqual(['Escape', 'Escape', 'Escape'])
    }, 10_000)

    afterEach(() => {
      vi.mocked(tmuxMock.sendKeys).mockReset().mockResolvedValue(undefined)
      vi.mocked(tmuxMock.backspace).mockReset().mockResolvedValue(undefined)
      capture.mockReset().mockResolvedValue('❯')
    })
  })

  describe('atWork', () => {
    const at2 = (above: string, below = 'custom line') => `${above}\n${rule}\n❯ \n${rule}\n  ${below}`
    afterEach(() => { capture.mockReset().mockResolvedValue('❯') })

    it('sees the working line turn, however rarely', async () => {
      let looks = 0
      capture.mockImplementation(async () => at2(++looks === 6 ? '✻ Musing…' : '✶ Musing…'))
      expect(await claudeAdapter.atWork(at)).toBe(true)
    })

    it('takes the footer at its word', async () => {
      capture.mockResolvedValue(at2('● ok', 'auto mode on · esc to interrupt'))
      expect(await claudeAdapter.atWork(at)).toBe(true)
    })

    it('is not fooled by a clock in the status line, or by words on screen', async () => {
      let looks = 0
      capture.mockImplementation(async () => at2('● press esc to interrupt', `12:00:0${++looks}`))
      expect(await claudeAdapter.atWork(at)).toBe(false)
    })
  })

  it('kill calls killSession', async () => {
    const handle = { tmuxName: 'test-session', claudeUuid: 'abc', jsonlPath: '/tmp/abc.jsonl' }
    await claudeAdapter.kill(handle)
    expect(tmuxMock.killSession).toHaveBeenCalledWith('test-session')
  })

  it('waitTuiReady resolves when capturePane matches TUI regex', async () => {
    // TUI_READY_RE matches the Claude status-bar footer (version + `│` separator)
    // or the `? for shortcuts` hint. A bare `❯` was the pre-2026-08 signal but
    // proved noisy (menu selectors use it too) — real ready detection now keys
    // on the version-bar line the TUI renders once the pane is settled.
    vi.mocked(tmuxMock.capturePane).mockResolvedValueOnce(
      '  ? for shortcuts  |  v2.1.266 │ Opus 5 │ /help for commands',
    )
    const handle = { tmuxName: 'test-session', claudeUuid: 'abc', jsonlPath: '/tmp/abc.jsonl' }
    await expect(claudeAdapter.waitTuiReady(handle, 2000)).resolves.toBeUndefined()
  })

  it('waitTuiReady resolves on a fullscreen pane, which renders no version separator', async () => {
    // Verbatim capture from a `tui: fullscreen` config dir on claude 2.1.267.
    // Two things defeat the older alternatives: the banner puts the version and
    // the model on separate lines with `·`, so there is no `v… │`, and the
    // bottom hint is a permanent permission-mode bar instead of
    // `? for shortcuts`. The TUI is fully ready here — note the composer
    // placeholder — so readiness has to key on the mode bar.
    vi.mocked(tmuxMock.capturePane).mockResolvedValueOnce(
      [
        ' ▐▛███▛█   Claude Code v2.1.267',
        '▝▜██████▀  Opus 5 (1M context) · Claude Team',
        '  ▝▝ ▝▝    /tmp/orchestron-e2e/ws-claude',
        '',
        '────────────────────────────────────────────────',
        '❯ Try "fix lint errors"',
        '────────────────────────────────────────────────',
        '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents',
      ].join('\n'),
    )
    const handle = { tmuxName: 'test-session', claudeUuid: 'abc', jsonlPath: '/tmp/abc.jsonl' }
    await expect(claudeAdapter.waitTuiReady(handle, 2000)).resolves.toBeUndefined()
  })

  it('waitTuiReady times out if TUI never ready', async () => {
    vi.mocked(tmuxMock.capturePane).mockResolvedValue('loading...')
    const handle = { tmuxName: 'test-session', claudeUuid: 'abc', jsonlPath: '/tmp/abc.jsonl' }
    await expect(claudeAdapter.waitTuiReady(handle, 300)).rejects.toThrow('timeout')
  })
})

describe('mangleCwd — matches Claude Code project directory naming', () => {
  it('replaces / with -', () => {
    expect(mangleCwd('/home/user/repo')).toBe('-home-user-repo')
  })

  it('replaces . with - so hidden folders yield -- where /. was', () => {
    // Matches what Claude Code actually creates under <CLAUDE_CONFIG_DIR>/projects/
    // for a workspace inside a dot-prefixed dir (e.g. `.openclaw`, `.claude`).
    expect(mangleCwd('/home/x/.openclaw/agents/nafutech/workspace'))
      .toBe('-home-x--openclaw-agents-nafutech-workspace')
  })

  it('replaces every dot, not just leading ones', () => {
    expect(mangleCwd('/tmp/my.dir/nested')).toBe('-tmp-my-dir-nested')
  })
})
