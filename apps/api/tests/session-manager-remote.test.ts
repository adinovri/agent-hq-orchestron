import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { SessionManager } from '../src/domain/session-manager.js'
import { RemoteControlError } from '../src/domain/remote-control.js'
import { AdapterRegistry } from '../src/adapters/registry.js'
import type { AgentAdapter, ResumeConfig, SessionMetadata, SpawnConfig, TmuxHandle } from '@agent-hq-orchestron/shared'

let tmpDir: string
let jsonl: string
let n = 0
let atRest: boolean

/** Behaves like the Claude adapter where Remote Control is concerned. */
function makeAdapter(over?: Partial<AgentAdapter>) {
  const start = async (cfg: ResumeConfig | SpawnConfig): Promise<TmuxHandle> => ({
    tmuxName: `t${++n}${cfg.remote?.mode === 'on' ? '-rc' : ''}`, claudeUuid: 'c-1', jsonlPath: jsonl,
  })
  return {
    name: 'mock',
    spawn: vi.fn(start),
    resume: vi.fn((_: string, cfg: ResumeConfig) => start(cfg)),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    waitTuiReady: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    remote: {
      launchedOn: (h: TmuxHandle) => h.tmuxName.endsWith('-rc'),
      atRest: vi.fn(async () => atRest),
      state: vi.fn().mockResolvedValue('connected'),
    },
    ...over,
  } satisfies AgentAdapter
}

function makeManager(adapter: AgentAdapter = makeAdapter(), over: { enabled?: boolean; idleTimeoutMs?: number; busyPollMs?: number; busyMaxAgeMs?: number } = {}) {
  const registry = new AdapterRegistry()
  registry.register('claude', adapter)
  registry.register('codex', { ...makeAdapter(), remote: undefined } as AgentAdapter)
  const mgr = new SessionManager({
    dataDir: tmpDir, maxConcurrent: 20, idleTimeoutMs: over.idleTimeoutMs, busyPollMs: over.busyPollMs, busyMaxAgeMs: over.busyMaxAgeMs,
    remoteControl: over.enabled === false ? undefined : { apiUrl: 'http://127.0.0.1:1', token: 'tok', hookScriptPath: '/x/remote-hook.js', answerMs: 100 },
  }, registry)
  mgr.setProjectResolver(async () => ({ path: tmpDir }))
  return mgr
}

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const recordPath = (id: string) => path.join(tmpDir, 'sessions', `${id}.json`)
const read = (id = A) => JSON.parse(fs.readFileSync(recordPath(id), 'utf8')) as SessionMetadata
const until = (status: string, id = A) => vi.waitFor(() => expect(read(id).status).toBe(status))
const lastLaunch = (a: AgentAdapter) => vi.mocked(a.resume).mock.calls.at(-1)![1]

function seed(over: Partial<SessionMetadata> = {}): string {
  fs.mkdirSync(path.join(tmpDir, 'sessions'), { recursive: true })
  const now = new Date().toISOString()
  fs.writeFileSync(recordPath(A), JSON.stringify({
    id: A, name: 'report', projectId: 'p1', agentType: 'claude', status: 'idle', useTmux: true, tmuxName: 't0',
    claudeSessionUuid: 'c-1', jsonlPath: jsonl, initialPrompt: 'hi', finalResponse: null, tokenUsage: null,
    costUsd: null, startedAt: now, endedAt: null, detached: false, parentSessionId: null, metadata: {}, ...over,
  } satisfies SessionMetadata))
  return A
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-test-'))
  jsonl = path.join(tmpDir, 'transcript.jsonl')
  fs.writeFileSync(jsonl, '')
  atRest = true
})
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 50))
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('switching on', () => {
  it('relaunches a resting session on the same conversation', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await mgr.setRemoteControl(seed(), true)
    expect(adapter.kill).toHaveBeenCalledWith(expect.objectContaining({ tmuxName: 't0' }))
    expect(adapter.resume).toHaveBeenCalledWith('c-1', expect.objectContaining({ name: 'report', remote: expect.objectContaining({ mode: 'on' }) }))
    await until('idle')
    expect(await mgr.remoteStatus(A)).toMatchObject({ remoteControl: true, state: 'connected' })
    // Landing idle again must not start another round.
    await new Promise((r) => setTimeout(r, 50))
    expect(adapter.resume).toHaveBeenCalledTimes(1)
  })

  it('gives this session alone the settings, with the token kept out of the command line', async () => {
    const adapter = makeAdapter()
    await makeManager(adapter).setRemoteControl(seed(), true)
    const { remote } = lastLaunch(adapter)
    const settings = JSON.parse(fs.readFileSync((remote as { settingsPath: string }).settingsPath, 'utf8'))
    expect(settings.crossSessionInbound).toBe('accept')
    const hook = settings.hooks.UserPromptSubmit[0].hooks[0]
    const askPath = path.join(tmpDir, 'remote-control', `${A}.ask`)
    expect(fs.existsSync(askPath)).toBe(true)
    // Its output names the file to watch, so Claude has to wait for it.
    expect(settings.hooks.SessionStart[0].hooks[0].async).toBe(false)
    expect(JSON.stringify(settings)).not.toContain('tok"')
    expect(JSON.parse(fs.readFileSync(hook.args[1], 'utf8'))).toEqual({ apiUrl: 'http://127.0.0.1:1', token: 'tok', sessionId: A, askPath })
    expect(fs.statSync(hook.args[1]).mode & 0o077).toBe(0)
    await until('idle')
  })

  it('waits for the end of a turn, then does it', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await mgr.setRemoteControl(seed({ status: 'running' }), true)
    expect(adapter.resume).not.toHaveBeenCalled()
    expect((await mgr.remoteStatus(A)).state).toBe('pending')
    await mgr.transition(A, 'idle')
    await vi.waitFor(() => expect(adapter.resume).toHaveBeenCalledTimes(1))
    await until('idle')
  })

  it.each([true, false])('waits for background commands to finish, then does it (switching %s, kept awake)', async (on) => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter, { busyPollMs: 5, busyMaxAgeMs: 0 })
    let hasBg = true
    vi.spyOn(mgr as unknown as { probePaneDescendants: () => Promise<unknown> }, 'probePaneDescendants')
      .mockImplementation(async () => ({ hasBg, samples: [] }))
    seed({ status: 'busy', keepAwake: true, remoteControl: !on, tmuxName: on ? 't0' : 't0-rc' })
    await mgr.setRemoteControl(A, on)
    await new Promise((r) => setTimeout(r, 40))
    expect(adapter.kill).not.toHaveBeenCalled()
    expect((await mgr.remoteStatus(A)).state).toBe('pending')
    hasBg = false
    await vi.waitFor(() => expect(adapter.resume).toHaveBeenCalledTimes(1))
    await until('idle')
  })

  it.each([
    ['the pane is busy or asking something', {}, false],
    ['a selector is waiting for an answer', { status: 'needs_input', pendingPrompt: { question: '?', options: [], detectedAt: '' } }, true],
  ])('leaves the process alone while %s', async (_, over, rest) => {
    atRest = rest
    const adapter = makeAdapter()
    await makeManager(adapter).setRemoteControl(seed(over as unknown as Partial<SessionMetadata>), true)
    expect(adapter.kill).not.toHaveBeenCalled()
    expect(read().remoteControl).toBe(true)
  })

  it.each(['sleeping', 'succeeded'] as const)('is only saved for a %s session, and used when it opens', async (status) => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await mgr.setRemoteControl(seed({ status }), true)
    expect(adapter.resume).not.toHaveBeenCalled()
    expect((await mgr.remoteStatus(A)).state).toBe('not-running')
    if (status === 'sleeping') await mgr.sendInput(A, 'go')
    else await mgr.reopen(A, tmpDir)
    expect(lastLaunch(adapter).remote).toMatchObject({ mode: 'on' })
  })

  it.each([
    ['the instance has it turned off', {}, { enabled: false }],
    ['the session has no name', { name: undefined }, {}],
    ['it is a fork', { metadata: { forkedFrom: 'x' } }, {}],
    ['it is headless', { useTmux: false }, {}],
    ['it is not Claude', { agentType: 'codex' }, {}],
  ] as const)('is refused when %s', async (_, over, config) => {
    await expect(makeManager(undefined, config).setRemoteControl(seed(over as Partial<SessionMetadata>), true)).rejects.toBeInstanceOf(RemoteControlError)
    expect(read().remoteControl).toBeUndefined()
  })

  it('works from the first launch', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const spawnCfg = { projectId: 'p1', agentType: 'claude', initialPrompt: 'hi', workspace: tmpDir, remoteControl: true } as const
    const s = await mgr.spawn({ ...spawnCfg, name: 'new-one' })
    expect(vi.mocked(adapter.spawn).mock.calls[0]![0]!.remote).toMatchObject({ mode: 'on' })
    expect(read(s.id).remoteControl).toBe(true)
    await expect(mgr.spawn(spawnCfg)).rejects.toBeInstanceOf(RemoteControlError)
    expect(adapter.spawn).toHaveBeenCalledTimes(1)
  })
})

describe('switching off', () => {
  it('relaunches with it disabled, and stays disabled at later launches', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await mgr.setRemoteControl(seed({ remoteControl: true, tmuxName: 't0-rc' }), false)
    expect(lastLaunch(adapter).remote).toEqual({ mode: 'off' })
    await until('idle')
    await mgr.archive(A)
    await mgr.reopen(A, tmpDir)
    expect(lastLaunch(adapter).remote).toEqual({ mode: 'off' })
  })

  it('does nothing to a session that never had it', async () => {
    const adapter = makeAdapter()
    await makeManager(adapter).setRemoteControl(seed(), false)
    expect(adapter.kill).not.toHaveBeenCalled()
    expect(read()).not.toHaveProperty('remoteControl')
  })

  it('happens to every session when the instance turns it off', async () => {
    const adapter = makeAdapter()
    await makeManager(adapter, { enabled: false }).reopen(seed({ status: 'succeeded', remoteControl: true }), tmpDir)
    expect(lastLaunch(adapter).remote).toEqual({ mode: 'off' })
  })
})

describe('staying awake', () => {
  it('does not sleep while on, and follows keep-awake again once off', async () => {
    const mgr = makeManager(undefined, { idleTimeoutMs: 1 })
    seed({ remoteControl: true, tmuxName: 't0-rc', idleSince: new Date(0).toISOString() })
    await mgr.warmShutdown(A)
    expect(read()).toMatchObject({ status: 'idle' })
    expect(read()).not.toHaveProperty('keepAwake')
    await mgr.setRemoteControl(A, false)
    await until('sleeping')
  })
})

describe('archive and fork', () => {
  it('an archive ends it, and connect may bring it back', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await mgr.archive(seed({ remoteControl: true, tmuxName: 't0-rc' }))
    expect(read().remoteControl).toBeNull()
    await mgr.connect(A)
    expect(lastLaunch(adapter).remote).toMatchObject({ mode: 'on' })
    await until('idle')
  })

  it('a fork never takes over the original’s connection', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const fork = await mgr.clone(seed({ status: 'succeeded', remoteControl: true }), { workspace: tmpDir })
    expect(lastLaunch(adapter).remote).toEqual({ mode: 'off' })
    expect(fork.remoteControl).toBeNull()
  })
})

describe('connect', () => {
  it.each(['idle', 'sleeping', 'succeeded', 'killed'] as const)('opens a session that is %s', async (status) => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await mgr.connect(seed({ status }))
    expect(adapter.resume).toHaveBeenCalledTimes(1)
    expect(lastLaunch(adapter).remote).toMatchObject({ mode: 'on' })
    await until('idle')
    expect((await mgr.remoteStatus(A)).state).toBe('connected')
  })

  it('touches nothing when it is already on', async () => {
    const adapter = makeAdapter()
    await makeManager(adapter).connect(seed({ remoteControl: true, tmuxName: 't0-rc' }))
    expect(adapter.resume).not.toHaveBeenCalled()
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('does not undo a person’s off', async () => {
    const adapter = makeAdapter()
    await expect(makeManager(adapter).connect(seed({ status: 'succeeded', remoteControl: false }))).rejects.toThrow('switched off')
    expect(adapter.resume).not.toHaveBeenCalled()
  })

  it('brings a finished headless session back in tmux', async () => {
    const adapter = makeAdapter()
    await makeManager(adapter).connect(seed({ status: 'succeeded', useTmux: false }))
    expect(adapter.resume).toHaveBeenCalled()
    expect(read().useTmux).toBe(true)
    await until('idle')
  })

  it('refuses prompts while the process is being replaced', async () => {
    let started!: () => void
    const adapter = makeAdapter({ waitTuiReady: vi.fn(() => new Promise<void>((r) => { started = r })) })
    const mgr = makeManager(adapter)
    await mgr.connect(seed())
    await expect(mgr.sendInput(A, 'go')).rejects.toThrow('spawning')
    started()
    await until('idle')
  })

  it('records why a launch failed', async () => {
    const adapter = makeAdapter({ waitTuiReady: vi.fn().mockRejectedValue(new Error('needs a one-time approval')) })
    await makeManager(adapter).connect(seed({ status: 'sleeping' }))
    await until('failed')
    await vi.waitFor(() => expect(read().failureReason).toContain('one-time approval'))
  })
})

describe('asking a session about its connection', () => {
  const askPath = () => path.join(tmpDir, 'remote-control', `${A}.ask`)
  /** Claude's side: runs the hook when the file changes. */
  function answering(mgr: SessionManager, id: () => string | null) {
    fs.mkdirSync(path.dirname(askPath()), { recursive: true })
    fs.writeFileSync(askPath(), '')
    let last = ''
    let asked = 0
    const t = setInterval(() => {
      const now = fs.readFileSync(askPath(), 'utf8')
      if (now === last) return
      last = now
      asked += 1
      void mgr.remoteEvent(A, 'state', id())
    }, 5)
    return { asked: () => asked, stop: () => clearInterval(t) }
  }
  const footer = (state: string) => makeAdapter({ remote: {
    launchedOn: (h: TmuxHandle) => h.tmuxName.endsWith('-rc'), atRest: async () => true, state: vi.fn().mockResolvedValue(state),
  } } as Partial<AgentAdapter>)

  it('finds the connection when the footer hides it, and leaves the status alone', async () => {
    const mgr = makeManager(footer('unknown'))
    seed({ remoteControl: true, tmuxName: 't0-rc' })
    const claude = answering(mgr, () => 'session_abc')
    expect(await mgr.remoteStatus(A)).toEqual({ remoteControl: true, state: 'connected', remoteSessionId: 'session_abc' })
    expect(await mgr.remoteStatus(A)).toMatchObject({ state: 'connected' })
    expect(claude.asked()).toBe(1)
    expect(read()).toMatchObject({ status: 'idle', remoteSessionId: 'session_abc' })
    claude.stop()
  })

  it('knows the id before the first prompt when the footer shows the connection', async () => {
    const mgr = makeManager(footer('connected'))
    seed({ remoteControl: true, tmuxName: 't0-rc' })
    const claude = answering(mgr, () => 'session_abc')
    expect((await mgr.remoteStatus(A)).remoteSessionId).toBe('session_abc')
    claude.stop()
  })

  it('sees a connection come up between two questions', async () => {
    const mgr = makeManager(footer('unknown'))
    seed({ remoteControl: true, tmuxName: 't0-rc' })
    let id: string | null = null
    const claude = answering(mgr, () => id)
    expect((await mgr.remoteStatus(A)).state).toBe('unknown')
    id = 'session_abc'
    await new Promise((r) => setTimeout(r, 5))
    expect((await mgr.remoteStatus(A)).state).toBe('connected')
    claude.stop()
  })

  it.each(['unknown', 'connected'])('goes by the footer (%s) when nothing answers', async (shown) => {
    seed({ remoteControl: true, tmuxName: 't0-rc' })
    expect(await makeManager(footer(shown)).remoteStatus(A)).toEqual({ remoteControl: true, state: shown, remoteSessionId: null })
  })
})

describe('what the hooks report', () => {
  it('a prompt from outside makes the session run, and the transcript ends the turn', async () => {
    const mgr = makeManager()
    await mgr.remoteEvent(seed({ remoteControl: true, tmuxName: 't0-rc' }), 'prompt', 'session_abc')
    expect(read()).toMatchObject({ status: 'running', remoteSessionId: 'session_abc' })
    expect((await mgr.remoteStatus(A)).remoteSessionId).toBe('session_abc')
    await new Promise((r) => setTimeout(r, 100))
    fs.appendFileSync(jsonl, '{"type":"system","subtype":"turn_duration"}\n')
    await until('idle')
  })

  it('a turn cut short puts it back to rest', async () => {
    const mgr = makeManager()
    await mgr.remoteEvent(seed({ remoteControl: true, tmuxName: 't0-rc', status: 'running' }), 'end', 'session_abc')
    expect(read().status).toBe('idle')
  })
})
