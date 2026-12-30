import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { SessionManager } from '../src/domain/session-manager.js'
import { AdapterRegistry } from '../src/adapters/registry.js'
import type { AgentAdapter, SessionMetadata, TmuxHandle } from '@agent-hq-orchestron/shared'

let tmpDir: string

function makeAdapter(overrides?: Partial<AgentAdapter>): AgentAdapter {
  return {
    name: 'mock',
    spawn: vi.fn().mockResolvedValue({
      tmuxName: 'mock-session',
      claudeUuid: '00000000-0000-0000-0000-000000000001',
      jsonlPath: '/tmp/mock.jsonl',
    } satisfies TmuxHandle),
    resume: vi.fn().mockResolvedValue({
      tmuxName: 'mock-resume',
      claudeUuid: '00000000-0000-0000-0000-000000000001',
      jsonlPath: '/tmp/mock.jsonl',
    } satisfies TmuxHandle),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    waitTuiReady: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

function makeManager(adapter: AgentAdapter, extra?: { busyPollMs?: number; busyMaxAgeMs?: number; idleTimeoutMs?: number }) {
  const registry = new AdapterRegistry()
  registry.register('claude', adapter)
  return new SessionManager(
    { dataDir: tmpDir, maxConcurrent: 10, busyPollMs: 60_000, busyMaxAgeMs: 24 * 60 * 60 * 1000, ...extra },
    registry,
  )
}

function seedSession(id: string, over: Partial<SessionMetadata>): void {
  const sessionsDir = path.join(tmpDir, 'sessions')
  fs.mkdirSync(sessionsDir, { recursive: true })
  const now = new Date().toISOString()
  const rec: SessionMetadata = {
    id,
    projectId: 'p1',
    agentType: 'claude',
    status: 'running',
    useTmux: true,
    tmuxName: 'mock-session',
    claudeSessionUuid: '00000000-0000-0000-0000-000000000001',
    jsonlPath: '/tmp/mock.jsonl',
    initialPrompt: 'hi',
    finalResponse: null,
    tokenUsage: null,
    costUsd: null,
    startedAt: now,
    endedAt: null,
    lastActivityAt: now,
    idleSince: null,
    detached: false,
    parentSessionId: null,
    metadata: {},
    ...over,
  }
  fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify(rec))
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'busy-state-test-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

// ── probePaneDescendants ──────────────────────────────────────────────────────

describe('probePaneDescendants', () => {
  it('returns hasBg=false when tmux list-panes fails', async () => {
    const mgr = makeManager(makeAdapter())
    // No tmux running in test env — exec will fail
    const result = await mgr.probePaneDescendants('nonexistent-pane', 'claude')
    expect(result.hasBg).toBe(false)
    expect(result.samples).toEqual([])
  })

  it('returns hasBg=false for a session that has no bg processes (via poll tick)', async () => {
    const mgr = makeManager(makeAdapter(), { busyPollMs: 999_999, busyMaxAgeMs: 24 * 60 * 60 * 1000 })
    const id = 'aaaaaaaa-0000-0000-0000-000000000099'
    seedSession(id, { status: 'busy' })
    // Stub probe to return hasBg=false → should transition to idle
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(mgr as any, 'probePaneDescendants').mockResolvedValue({ hasBg: false, samples: [] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now())
    const sessionsDir = path.join(tmpDir, 'sessions')
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('idle')
  })
})

// ── State machine transitions ──────────────────────────────────────────────────

describe('busy state transitions', () => {
  it('running → busy is a valid transition', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'aaaaaaaa-0000-0000-0000-000000000001'
    seedSession(id, { status: 'running' })
    const result = await mgr.transition(id, 'busy')
    expect(result.status).toBe('busy')
  })

  it('busy → idle is a valid transition', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'aaaaaaaa-0000-0000-0000-000000000002'
    seedSession(id, { status: 'busy' })
    const result = await mgr.transition(id, 'idle')
    expect(result.status).toBe('idle')
  })

  it('busy → running is a valid transition', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'aaaaaaaa-0000-0000-0000-000000000003'
    seedSession(id, { status: 'busy' })
    const result = await mgr.transition(id, 'running')
    expect(result.status).toBe('running')
  })

  it('busy → sleeping is a valid transition', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'aaaaaaaa-0000-0000-0000-000000000004'
    seedSession(id, { status: 'busy' })
    const result = await mgr.transition(id, 'sleeping')
    expect(result.status).toBe('sleeping')
  })

  it('busy does NOT set idleSince', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'aaaaaaaa-0000-0000-0000-000000000005'
    seedSession(id, { status: 'running' })
    const result = await mgr.transition(id, 'busy')
    expect(result.idleSince).toBeNull()
  })

  it('idle DOES set idleSince when entered from non-idle', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'aaaaaaaa-0000-0000-0000-000000000006'
    seedSession(id, { status: 'busy', idleSince: null })
    const result = await mgr.transition(id, 'idle')
    expect(result.idleSince).toBeTruthy()
  })

  it('busy → idle → sleeping flows through the sweeper', async () => {
    // idleTimeoutMs=0 disables sweeper, so transition to sleeping manually
    const mgr = makeManager(makeAdapter(), { idleTimeoutMs: 0 })
    const id = 'aaaaaaaa-0000-0000-0000-000000000007'
    seedSession(id, { status: 'busy' })
    await mgr.transition(id, 'idle')
    const result = await mgr.transition(id, 'sleeping')
    expect(result.status).toBe('sleeping')
  })
})

// ── Busy does NOT get swept by warmShutdown ───────────────────────────────────

describe('busy is not swept by warmShutdown', () => {
  it('warmShutdown is a no-op on a busy session', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const id = 'bbbbbbbb-0000-0000-0000-000000000001'
    seedSession(id, { status: 'busy' })
    // warmShutdown should not do anything for non-sweepable states
    await mgr.warmShutdown(id)
    const sessionsDir = path.join(tmpDir, 'sessions')
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('busy')
    expect(adapter.kill).not.toHaveBeenCalled()
  })
})

// ── busyMaxAgeMs cap guardrail ────────────────────────────────────────────────

describe('busy cap guardrail (_doBusyPollTick)', () => {
  it('forces idle when busyMaxAgeMs exceeded', async () => {
    // busyMaxAgeMs=0 so every tick triggers cap
    const mgr = makeManager(makeAdapter(), { busyPollMs: 999_999, busyMaxAgeMs: 0 })
    const id = 'cccccccc-0000-0000-0000-000000000001'
    seedSession(id, { status: 'busy' })
    // Call _doBusyPollTick directly (private, accessed via type assertion)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now() - 1)
    const sessionsDir = path.join(tmpDir, 'sessions')
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('idle')
  })

  it('transitions to idle when probe returns hasBg=false', async () => {
    const mgr = makeManager(makeAdapter(), { busyPollMs: 999_999, busyMaxAgeMs: 24 * 60 * 60 * 1000 })
    const id = 'cccccccc-0000-0000-0000-000000000002'
    seedSession(id, { status: 'busy' })
    // Stub probe to return hasBg=false
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(mgr as any, 'probePaneDescendants').mockResolvedValue({ hasBg: false, samples: [] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now())
    const sessionsDir = path.join(tmpDir, 'sessions')
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('idle')
  })

  it('stays busy and re-arms when probe returns hasBg=true', async () => {
    const mgr = makeManager(makeAdapter(), { busyPollMs: 999_999, busyMaxAgeMs: 24 * 60 * 60 * 1000 })
    const id = 'cccccccc-0000-0000-0000-000000000003'
    seedSession(id, { status: 'busy' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(mgr as any, 'probePaneDescendants').mockResolvedValue({ hasBg: true, samples: ['python3'] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now())
    const sessionsDir = path.join(tmpDir, 'sessions')
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('busy')
    // Poll should have been re-armed
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).busyPollers.has(id)).toBe(true)
  })

  it('leaves the session alone when a prompt came in during the look', async () => {
    const mgr = makeManager(makeAdapter(), { busyPollMs: 999_999, busyMaxAgeMs: 24 * 60 * 60 * 1000 })
    const id = 'cccccccc-0000-0000-0000-000000000005'
    seedSession(id, { status: 'busy' })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(mgr as any, 'probePaneDescendants').mockImplementation(async () => {
      await mgr.transition(id, 'running')
      return { hasBg: false, samples: [] }
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now())
    const rec = JSON.parse(fs.readFileSync(path.join(tmpDir, 'sessions', `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('running')
  })

  it('no-ops when session is no longer busy', async () => {
    const mgr = makeManager(makeAdapter(), { busyPollMs: 999_999, busyMaxAgeMs: 0 })
    const id = 'cccccccc-0000-0000-0000-000000000004'
    seedSession(id, { status: 'idle' })  // already idle
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now() - 1)
    const sessionsDir = path.join(tmpDir, 'sessions')
    const rec = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), 'utf8')) as SessionMetadata
    expect(rec.status).toBe('idle')  // unchanged
  })
})

// ── resumeIdleSweepers arms busy pollers ─────────────────────────────────────

describe('resumeIdleSweepers arms busy pollers', () => {
  it('arms a busy poller for a busy session on boot', async () => {
    const id = 'dddddddd-0000-0000-0000-000000000001'
    seedSession(id, { status: 'busy', lastActivityAt: new Date().toISOString() })
    const mgr = makeManager(makeAdapter())
    await mgr.resumeIdleSweepers()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).busyPollers.has(id)).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(mgr as any).clearBusyPoller(id)
  })

  it('arms one for keepAwake=true sessions too: they stop being busy like any other', async () => {
    const id = 'dddddddd-0000-0000-0000-000000000002'
    seedSession(id, { status: 'busy', keepAwake: true, lastActivityAt: new Date().toISOString() })
    const mgr = makeManager(makeAdapter())
    await mgr.resumeIdleSweepers()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).busyPollers.has(id)).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(mgr as any).clearBusyPoller(id)
  })
})

// ── background commands nobody would have looked for ──────────────────────────

describe('commands that run on under an idle session', () => {
  const id = 'aaaaaaaa-1111-0000-0000-000000000001'
  const record = () => JSON.parse(fs.readFileSync(path.join(tmpDir, 'sessions', `${id}.json`), 'utf8')) as SessionMetadata
  type Inner = {
    _doBusyPollTick(id: string, tmuxName: string, since: number): Promise<void>
    sweepIdlePanes(): Promise<void>
    idlePaneSweep: NodeJS.Timeout
  }
  /** `running`: whether the pane has background commands. */
  function setup(over: Partial<SessionMetadata>, running: () => boolean, adapterOver?: Partial<AgentAdapter>, extra?: Parameters<typeof makeManager>[1]) {
    const jsonlPath = path.join(tmpDir, 't.jsonl')
    fs.writeFileSync(jsonlPath, '')
    const adapter = makeAdapter(adapterOver)
    const mgr = makeManager(adapter, extra)
    seedSession(id, { jsonlPath, ...over })
    vi.spyOn(mgr, 'probePaneDescendants').mockImplementation(async () => {
      const hasBg = running()
      await new Promise((r) => setTimeout(r, 200))
      return { hasBg, samples: [] }
    })
    return { mgr, adapter, inner: mgr as unknown as Inner, jsonlPath }
  }

  describe('when the web page has the transcript read at the end of the turn', () => {
    it('is busy all the same', async () => {
      const { mgr, adapter, jsonlPath } = setup({ status: 'idle' }, () => true)
      vi.mocked(adapter.sendPrompt).mockImplementation(async () => fs.appendFileSync(jsonlPath, '{"type":"system","subtype":"turn_duration"}\n'))
      await mgr.sendInput(id, 'hi')
      const seen = new Set<string>()
      for (let i = 0; i < 10; i++) {
        await mgr.reconcileTurnEnd(id, 'ok')
        await new Promise((r) => setTimeout(r, 60))
        seen.add(record().status)
      }
      expect([...seen]).toEqual(['running', 'busy'])
    })

    it('is busy too when nobody follows the turn any more', async () => {
      const { mgr } = setup({ status: 'running' }, () => true)
      await Promise.all([mgr.reconcileTurnEnd(id, 'ok'), mgr.reconcileTurnEnd(id, 'ok')])
      expect(record().status).toBe('busy')
    })

    it('still asks for the person when the turn ended on a question', async () => {
      const { mgr } = setup({ status: 'idle' }, () => true)
      await mgr.sendInput(id, 'hi')
      await mgr.reconcileTurnEnd(id, 'Which one do you want?')
      await vi.waitFor(() => expect(record().status).toBe('needs_input'))
    })

    it('does not end a turn that has yet to reach the transcript', async () => {
      const { mgr } = setup({ status: 'idle' }, () => false, { atWork: async () => true })
      await mgr.sendInput(id, 'hi')
      await mgr.reconcileTurnEnd(id, 'the answer before')
      await new Promise((r) => setTimeout(r, 500))
      expect(record().status).toBe('running')
    })

    it('leaves a Codex turn as it was: it goes straight to idle', async () => {
      const { mgr } = setup({ status: 'running', agentType: 'codex' }, () => true)
      await mgr.reconcileTurnEnd(id, 'ok')
      expect(record().status).toBe('idle')
    })
  })

  it('stays busy between two commands, while the agent goes on by itself', async () => {
    let atWork = true
    const { inner } = setup({ status: 'busy' }, () => false, { atWork: async () => atWork })
    await inner._doBusyPollTick(id, 'mock-session', Date.now())
    expect(record().status).toBe('busy')
    atWork = false
    await inner._doBusyPollTick(id, 'mock-session', Date.now())
    expect(record().status).toBe('idle')
  })

  it('goes back to busy when one is found later', async () => {
    let running = false
    const { inner } = setup({ status: 'idle' }, () => running)
    await inner.sweepIdlePanes()
    expect(record().status).toBe('idle')
    running = true
    await inner.sweepIdlePanes()
    expect(record()).toMatchObject({ status: 'busy', idleSince: null })
  })

  it('looks for that every so often, also with the idle timer off', async () => {
    const { mgr, inner } = setup({ status: 'idle' }, () => true, undefined, { busyPollMs: 100, idleTimeoutMs: 0 })
    await mgr.resumeIdleSweepers()
    await vi.waitFor(() => expect(record().status).toBe('busy'))
    clearInterval(inner.idlePaneSweep)
    await mgr.transition(id, 'killed')
  })

  it.each([
    ['needs_input', {}], ['idle', { agentType: 'codex' }], ['idle', { useTmux: false }],
  ] as const)('leaves %s %j alone', async (status, over) => {
    const { inner } = setup({ status, ...over }, () => true)
    await inner.sweepIdlePanes()
    expect(record().status).toBe(status)
  })

  it('leaves a prompt that came in during the look alone', async () => {
    const { mgr, inner } = setup({ status: 'idle' }, () => true)
    const sweep = inner.sweepIdlePanes()
    await mgr.transition(id, 'running')
    await sweep
    expect(record().status).toBe('running')
  })

  it.each([
    ['a command runs', true, false], ['the agent is at work', false, true],
  ])('is not put to sleep while %s', async (_, running, atWork) => {
    const { mgr, adapter } = setup({ status: 'idle' }, () => running, { atWork: async () => atWork })
    await mgr.warmShutdown(id)
    expect(adapter.kill).not.toHaveBeenCalled()
    expect(record().status).toBe('busy')
  })

  it('is not put to sleep when a prompt comes in during the look', async () => {
    const { mgr, adapter } = setup({ status: 'idle' }, () => false)
    const sleep = mgr.warmShutdown(id)
    await mgr.transition(id, 'running')
    await sleep
    expect(adapter.kill).not.toHaveBeenCalled()
    expect(record().status).toBe('running')
  })

  it('may sleep once it was busy for too long, until the next prompt', async () => {
    const { mgr, adapter, inner } = setup({ status: 'busy' }, () => true, undefined, { busyMaxAgeMs: 1_000 })
    await inner._doBusyPollTick(id, 'mock-session', Date.now() - 2_000)
    await inner.sweepIdlePanes()
    expect(record().status).toBe('idle')
    await mgr.transition(id, 'running')
    await mgr.transition(id, 'idle')
    await inner.sweepIdlePanes()
    expect(record().status).toBe('busy')
    await inner._doBusyPollTick(id, 'mock-session', Date.now() - 2_000)
    await mgr.warmShutdown(id)
    expect(adapter.kill).toHaveBeenCalled()
    expect(record().status).toBe('sleeping')
  })

  it('can be interrupted, since the agent may have gone on by itself', async () => {
    const interrupt = vi.fn().mockResolvedValue(false)
    const { mgr } = setup({ status: 'busy' }, () => true, { atWork: async () => true, interrupt })
    await mgr.interrupt(id)
    expect(interrupt).toHaveBeenCalled()
    expect(record().status).toBe('busy')
  })
})
