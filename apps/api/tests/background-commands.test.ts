import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeCommands, listProcesses, parseProcesses, unknownDescendants } from '../src/domain/background-commands.js'
import { SessionManager } from '../src/domain/session-manager.js'
import { AdapterRegistry } from '../src/adapters/registry.js'

const names = (procs: { name: string }[]) => procs.map((p) => p.name)

describe('claudeCommands', () => {
  // As seen under Claude Code 2.1.358.
  const companions = `
    1     0     1 systemd
  100     1   100 tmux: server
  200   100   200 claude
  201   200   200 python3
  202   200   200 npm exec some-s
  203   202   200 sh
  204   203   200 uv
  205   201   205 chrome
  206   205   205 chrome`

  it('leaves out MCP servers, whatever their name, and what they start', () => {
    expect(claudeCommands(parseProcesses(companions), 200)).toEqual([])
  })

  it('finds a background command, also one with a name every session has', () => {
    const procs = parseProcesses(`${companions}\n  300   200   300 bash\n  301   300   300 node`)
    expect(names(claudeCommands(procs, 200))).toEqual(['bash'])
  })

  // Linux cuts names to 15 characters, so "mcp" isn't in them here.
  const viaNpm = `
  400   100   400 claude
  401   400   400 node-MainThread
  402   400   400 some-mcp-server
  403   400   400 npm exec @scope
  404   403   400 sh
  405   404   400 node-MainThread
  406   400   400 npm exec @scope
  407   406   400 sh
  408   407   400 node-MainThread
  409   400   400 node-MainThread`

  it('leaves out servers run through npm, also one that came up late', () => {
    expect(claudeCommands(parseProcesses(viaNpm), 400)).toEqual([])
    expect(claudeCommands(parseProcesses(`${viaNpm}\n 9001   400   400 npm exec @scope\n 9002  9001   400 node`), 400)).toEqual([])
  })

  it('finds a background command run through npm among them', () => {
    const procs = parseProcesses(`${viaNpm}\n  500   400   500 zsh\n  501   500   500 npm exec @scope\n  502   501   500 node-MainThread`)
    expect(names(claudeCommands(procs, 400))).toEqual(['zsh'])
  })

  it('looks past a launcher', () => {
    const procs = parseProcesses('10 1 10 node\n11 10 10 claude\n12 11 10 python3\n13 11 13 zsh')
    expect(names(claudeCommands(procs, 10))).toEqual(['zsh'])
  })

  it('reads what macOS prints', () => {
    const procs = parseProcesses('  501     1   501 /Users/a b/.local/bin/claude\n  502   501   501 /usr/bin/python3\n  503   501   503 /bin/zsh\n')
    expect(procs[0]).toEqual({ pid: 501, ppid: 1, pgid: 501, name: 'claude' })
    expect(names(claudeCommands(procs, 501))).toEqual(['zsh'])
  })

  it('finds nothing in a pane that is gone', () => {
    expect(claudeCommands(parseProcesses(companions), 999)).toEqual([])
  })
})

it('unknownDescendants goes by name', () => {
  const procs = parseProcesses('10 1 10 node\n11 10 10 codex\n12 11 10 github-mcp-serv\n13 11 13 bash\n14 13 13 sleep\n15 10 10 node-MainThread')
  expect(names(unknownDescendants(procs, 10))).toEqual(['codex', 'sleep'])
})

it('listProcesses finds this very process', async () => {
  expect((await listProcesses()).find((p) => p.pid === process.pid)?.ppid).toBe(process.ppid)
})

const hasTmux = spawnSync('tmux', ['-V']).status === 0

describe.skipIf(!hasTmux)('probePaneDescendants on a real pane', () => {
  let dir: string
  let mgr: SessionManager
  const before = { tmpdir: process.env['TMUX_TMPDIR'], tmux: process.env['TMUX'] }

  /** Stands in for Claude: `companion` stays in its group, `command` gets its own. */
  function pane(name: string, companion: number, command: number) {
    const script = `const {spawn}=require('child_process');
      spawn('sleep',['${companion}']);
      ${command ? `spawn('sleep',['${command}'],{detached:true})` : ''};
      require('fs').writeFileSync(${JSON.stringify(path.join(dir, name))},'');
      setInterval(()=>{},1000)`
    execFileSync('tmux', ['new-session', '-d', '-s', name, process.execPath, '-e', script])
    return vi.waitFor(() => expect(fs.existsSync(path.join(dir, name))).toBe(true), 5_000)
  }

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'))
    process.env['TMUX_TMPDIR'] = dir
    delete process.env['TMUX']
    mgr = new SessionManager({ dataDir: dir, maxConcurrent: 1, busySettleMs: 600 }, new AdapterRegistry())
  })
  afterAll(() => {
    execFileSync('tmux', ['kill-server'])
    if (before.tmpdir === undefined) delete process.env['TMUX_TMPDIR']
    else process.env['TMUX_TMPDIR'] = before.tmpdir
    if (before.tmux !== undefined) process.env['TMUX'] = before.tmux
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('ignores a companion with a name it has never heard of', async () => {
    await pane('companion', 20, 0)
    expect(await mgr.probePaneDescendants('companion', 'claude')).toEqual({ hasBg: false, samples: [] })
  })

  it('finds a background command that stays', async () => {
    await pane('command', 20, 20)
    expect(await mgr.probePaneDescendants('command', 'claude', true)).toEqual({ hasBg: true, samples: ['sleep'] })
  })

  it('doesn\'t mistake a hook for one', async () => {
    await pane('hook', 20, 0.4)
    expect((await mgr.probePaneDescendants('hook', 'claude', true)).hasBg).toBe(false)
  })
})
