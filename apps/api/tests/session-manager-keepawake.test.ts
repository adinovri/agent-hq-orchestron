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

function makeManager(adapter: AgentAdapter, idleTimeoutMs = 100) {
  const registry = new AdapterRegistry()
  registry.register('claude', adapter)
  return new SessionManager(
    { dataDir: tmpDir, maxConcurrent: 10, idleTimeoutMs },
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
    status: 'idle',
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
    idleSince: now,
    detached: false,
    parentSessionId: null,
    metadata: {},
    ...over,
  }
  fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify(rec))
}

function readSession(id: string): SessionMetadata {
  return JSON.parse(
    fs.readFileSync(path.join(tmpDir, 'sessions', `${id}.json`), 'utf8')
  ) as SessionMetadata
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepawake-test-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

// ── keepAwake flag in metadata ────────────────────────────────────────────────

describe('keepAwake flag', () => {
  it('is not set by default', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'eeeeeeee-0000-0000-0000-000000000001'
    seedSession(id, {})
    const rec = readSession(id)
    expect(rec.keepAwake).toBeUndefined()
  })

  it('updateMetadata can set keepAwake=true on idle session', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'eeeeeeee-0000-0000-0000-000000000002'
    seedSession(id, { status: 'idle' })
    const updated = await mgr.updateMetadata(id, { keepAwake: true })
    expect(updated.keepAwake).toBe(true)
    expect(readSession(id).keepAwake).toBe(true)
  })

  it('updateMetadata can set keepAwake=false on idle session', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'eeeeeeee-0000-0000-0000-000000000003'
    seedSession(id, { status: 'idle', keepAwake: true })
    const updated = await mgr.updateMetadata(id, { keepAwake: false })
    expect(updated.keepAwake).toBe(false)
  })

  it('updateMetadata can set keepAwake on busy session', async () => {
    const mgr = makeManager(makeAdapter())
    const id = 'eeeeeeee-0000-0000-0000-000000000004'
    seedSession(id, { status: 'busy', idleSince: null })
    const updated = await mgr.updateMetadata(id, { keepAwake: true })
    expect(updated.keepAwake).toBe(true)
  })
})

// ── warmShutdown respects keepAwake ──────────────────────────────────────────

describe('warmShutdown skips keepAwake sessions', () => {
  it('does not kill tmux or transition when keepAwake=true', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const id = 'ffffffff-0000-0000-0000-000000000001'
    seedSession(id, { status: 'idle', keepAwake: true, idleSince: new Date().toISOString() })
    await mgr.warmShutdown(id)
    const rec = readSession(id)
    expect(rec.status).toBe('idle')
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('still shuts down when keepAwake=false', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const id = 'ffffffff-0000-0000-0000-000000000002'
    seedSession(id, { status: 'idle', keepAwake: false, idleSince: new Date().toISOString() })
    await mgr.warmShutdown(id)
    const rec = readSession(id)
    expect(rec.status).toBe('sleeping')
    expect(adapter.kill).toHaveBeenCalled()
  })
})

// ── resumeIdleSweepers skips keepAwake idle sessions ─────────────────────────

describe('resumeIdleSweepers skips keepAwake sessions', () => {
  it('does not arm idle sweeper for keepAwake=true idle session', async () => {
    const id = 'aaaaaaaa-1111-0000-0000-000000000001'
    // Set idleSince far in the past so it would normally be swept immediately.
    seedSession(id, {
      status: 'idle',
      keepAwake: true,
      idleSince: new Date(Date.now() - 999_999).toISOString(),
    })
    const adapter = makeAdapter()
    const mgr = makeManager(adapter, 100)  // 100ms idle timeout
    await mgr.resumeIdleSweepers()
    // Sleep briefly to let any rogue timer fire
    await new Promise((r) => setTimeout(r, 50))
    const rec = readSession(id)
    expect(rec.status).toBe('idle')
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('arms idle sweeper normally for keepAwake=false', async () => {
    const id = 'aaaaaaaa-1111-0000-0000-000000000002'
    seedSession(id, {
      status: 'idle',
      keepAwake: false,
      idleSince: new Date(Date.now() - 999_999).toISOString(),
    })
    const adapter = makeAdapter()
    const mgr = makeManager(adapter, 1)  // 1ms idle timeout — fires immediately
    await mgr.resumeIdleSweepers()
    // Let the timer fire
    await new Promise((r) => setTimeout(r, 100))
    const rec = readSession(id)
    expect(rec.status).toBe('sleeping')
  })
})

// ── busy poll and keepAwake ──────────────────────────────────────────────────

describe('busy poll and keepAwake', () => {
  it('goes to idle once the background commands are done, and stays open', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter, 1)
    const id = 'bbbbbbbb-1111-0000-0000-000000000001'
    seedSession(id, { status: 'busy', keepAwake: true, idleSince: null })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(mgr as any, 'probePaneDescendants').mockResolvedValue({ hasBg: false, samples: [] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', Date.now())
    const rec = readSession(id)
    expect(rec.status).toBe('idle')
    await new Promise((r) => setTimeout(r, 50))
    expect(readSession(id).status).toBe('idle')
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('stays busy while they run, however long that takes', async () => {
    const mgr = makeManager(makeAdapter(), 0)
    const id = 'bbbbbbbb-1111-0000-0000-000000000002'
    seedSession(id, { status: 'busy', keepAwake: true, idleSince: null })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(mgr as any, 'probePaneDescendants').mockResolvedValue({ hasBg: true, samples: ['sleep'] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any)._doBusyPollTick(id, 'mock-session', 0)
    expect(readSession(id).status).toBe('busy')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(mgr as any).clearBusyPoller(id)
  })
})

// ── spawn persists keepAwake ──────────────────────────────────────────────────

describe('spawn persists keepAwake', () => {
  it('sets keepAwake=true on the session record when passed in SpawnConfig', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const session = await mgr.spawn({
      projectId: 'p1',
      agentType: 'claude',
      initialPrompt: 'hi',
      workspace: tmpDir,
      keepAwake: true,
    })
    expect(session.keepAwake).toBe(true)
    expect(readSession(session.id).keepAwake).toBe(true)
  })

  it('defaults keepAwake to false when not passed', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const session = await mgr.spawn({
      projectId: 'p1',
      agentType: 'claude',
      initialPrompt: 'hi',
      workspace: tmpDir,
    })
    expect(session.keepAwake).toBe(false)
  })
})

// ── clone inherits keepAwake from parent ──────────────────────────────────────

describe('clone inherits keepAwake', () => {
  it('fork of a keepAwake=true session also has keepAwake=true', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)

    // Seed a terminal session with keepAwake=true and a mock jsonlPath on disk
    const originalId = 'cccccccc-1111-0000-0000-000000000001'
    const jsonlPath = path.join(tmpDir, 'mock-transcript.jsonl')
    fs.writeFileSync(jsonlPath, '')
    seedSession(originalId, { status: 'succeeded', keepAwake: true, jsonlPath })

    const clone = await mgr.clone(
      originalId,
      { workspace: tmpDir, configDir: undefined },
      undefined,
    )
    expect(clone.keepAwake).toBe(true)
    expect(readSession(clone.id).keepAwake).toBe(true)
  })

  it('fork of a keepAwake=false session also has keepAwake=false', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)

    const originalId = 'cccccccc-1111-0000-0000-000000000002'
    const jsonlPath = path.join(tmpDir, 'mock-transcript2.jsonl')
    fs.writeFileSync(jsonlPath, '')
    seedSession(originalId, { status: 'succeeded', keepAwake: false, jsonlPath })

    const clone = await mgr.clone(
      originalId,
      { workspace: tmpDir, configDir: undefined },
      undefined,
    )
    expect(clone.keepAwake).toBe(false)
  })
})

// ── an answer faster than we can look ─────────────────────────────────────────

describe('a turn that is over before we look', () => {
  function answersAtOnce(jsonlPath: string) {
    const adapter = makeAdapter()
    vi.mocked(adapter.sendPrompt).mockImplementation(async () => {
      fs.mkdirSync(path.dirname(jsonlPath), { recursive: true })
      fs.appendFileSync(jsonlPath, '{"type":"system","subtype":"turn_duration"}\n')
    })
    return adapter
  }

  it('still ends after a send', async () => {
    const jsonlPath = path.join(tmpDir, 'fast.jsonl')
    fs.writeFileSync(jsonlPath, '{"type":"user"}\n')
    const id = 'dddddddd-1111-0000-0000-000000000001'
    seedSession(id, { status: 'idle', keepAwake: true, jsonlPath, idleSince: null })
    await makeManager(answersAtOnce(jsonlPath)).sendInput(id, 'hi')
    await vi.waitFor(() => expect(readSession(id).status).toBe('idle'))
  })

  it('still ends after a spawn, in a folder the agent had yet to make', async () => {
    const jsonlPath = path.join(tmpDir, 'not-there-yet', 'first.jsonl')
    const adapter = answersAtOnce(jsonlPath)
    vi.mocked(adapter.spawn).mockResolvedValue({ tmuxName: 'mock-session', claudeUuid: 'c-1', jsonlPath })
    const session = await makeManager(adapter).spawn({
      projectId: 'p1', agentType: 'claude', initialPrompt: 'hi', workspace: tmpDir, keepAwake: true,
    })
    await vi.waitFor(() => expect(readSession(session.id).status).toBe('idle'))
  })
})

// ── commands the agent handles by itself ─────────────────────────────────────

describe('a command without a turn', () => {
  const output = '{"type":"system","subtype":"local_command","content":"<local-command-stdout>x</local-command-stdout>"}\n'
  const typed = (text: string) => JSON.stringify({ type: 'user', message: { content: text } }) + '\n'
  const end = '{"type":"system","subtype":"turn_duration"}\n'

  function setup(id: string, onSend: (prompt: string, jsonlPath: string) => void, over: Partial<AgentAdapter> = {}) {
    const jsonlPath = path.join(tmpDir, 'commands.jsonl')
    fs.writeFileSync(jsonlPath, '')
    const adapter = { ...makeAdapter(), ...over }
    vi.mocked(adapter.sendPrompt).mockImplementation(async (_, prompt) => onSend(prompt, jsonlPath))
    seedSession(id, { status: 'idle', jsonlPath, idleSince: null })
    return { mgr: makeManager(adapter as ReturnType<typeof makeAdapter>), jsonlPath }
  }
  const settled = () => new Promise((r) => setTimeout(r, 2_500))

  it('puts the session back to idle', async () => {
    const id = 'dddddddd-2222-0000-0000-000000000001'
    const { mgr } = setup(id, (_, file) => fs.appendFileSync(file, output))
    await mgr.sendInput(id, '/context')
    await vi.waitFor(() => expect(readSession(id).status).toBe('idle'))
  })

  it('does not end the turn it was sent into', async () => {
    const id = 'dddddddd-2222-0000-0000-000000000002'
    const { mgr, jsonlPath } = setup(id, (prompt, file) => fs.appendFileSync(file, prompt.startsWith('/') ? output : typed(prompt)))
    await mgr.sendInput(id, 'work')
    await mgr.sendInput(id, '/context')
    await settled()
    expect(readSession(id).status).toBe('running')
    fs.appendFileSync(jsonlPath, end)
    await vi.waitFor(() => expect(readSession(id).status).toBe('idle'), 3_000)
  }, 10_000)

  it('ends the second of two in a row as well', async () => {
    const id = 'dddddddd-2222-0000-0000-000000000003'
    const { mgr, jsonlPath } = setup(id, () => {})
    await mgr.sendInput(id, '/context')
    await mgr.sendInput(id, '/context')
    fs.appendFileSync(jsonlPath, output)
    await vi.waitFor(() => expect(readSession(id).status).toBe('idle'), 3_000)
  })

  it('asks for the person when it opens a dialog', async () => {
    const id = 'dddddddd-2222-0000-0000-000000000004'
    const { mgr } = setup(id, () => {}, { dialogOpen: async () => true })
    await mgr.sendInput(id, '/cost')
    expect(readSession(id).status).toBe('running')
    await vi.waitFor(() => expect(readSession(id).status).toBe('needs_input'), 3_000)
  })

  it('goes to idle when someone closes that dialog in the terminal', async () => {
    const id = 'dddddddd-2222-0000-0000-000000000006'
    let open = true
    const { mgr } = setup(id, () => {}, { dialogOpen: async () => open })
    await mgr.sendInput(id, '/cost')
    await vi.waitFor(() => expect(readSession(id).status).toBe('needs_input'), 3_000)
    open = false
    await vi.waitFor(() => expect(readSession(id).status).toBe('idle'), 4_000)
  }, 10_000)

  it('leaves a skill alone when that asks something in the middle of its turn', async () => {
    const id = 'dddddddd-2222-0000-0000-000000000005'
    const { mgr } = setup(id, (_, file) => fs.appendFileSync(file, typed('<command-message>x</command-message>')), { dialogOpen: async () => true })
    await mgr.sendInput(id, '/x')
    await settled()
    expect(readSession(id).status).toBe('running')
  }, 10_000)
})

// ── a dialog in the way of the next prompt ───────────────────────────────────

describe('sending while a dialog is open', () => {
  function setup(id: string, status: 'needs_input' | 'running', closes: boolean, transcript = '') {
    const jsonlPath = path.join(tmpDir, 'dialog.jsonl')
    fs.writeFileSync(jsonlPath, transcript)
    let open = true
    const closeDialog = vi.fn(async () => { if (closes) open = false; return closes })
    const adapter = { ...makeAdapter(), dialogOpen: async () => open, closeDialog }
    seedSession(id, { status, jsonlPath, idleSince: null })
    return { mgr: makeManager(adapter as ReturnType<typeof makeAdapter>), adapter, closeDialog, jsonlPath }
  }

  it('closes it first, and its last words do not end the turn', async () => {
    const id = 'dddddddd-3333-0000-0000-000000000001'
    const { mgr, adapter, jsonlPath } = setup(id, 'needs_input', true)
    await mgr.sendInput(id, 'go')
    expect(adapter.sendPrompt).toHaveBeenCalledTimes(1)
    fs.appendFileSync(jsonlPath, '{"type":"system","subtype":"local_command","content":"<local-command-stdout>Closed</local-command-stdout>"}\n')
    await new Promise((r) => setTimeout(r, 300))
    expect(readSession(id).status).toBe('running')
    fs.appendFileSync(jsonlPath, '{"type":"system","subtype":"turn_duration"}\n')
    await vi.waitFor(() => expect(readSession(id).status).toBe('idle'), 3_000)
  })

  it('refuses when it does not close', async () => {
    const id = 'dddddddd-3333-0000-0000-000000000002'
    const { mgr, adapter } = setup(id, 'needs_input', false)
    await expect(mgr.sendInput(id, 'go')).rejects.toThrow('Cannot send input')
    expect(adapter.sendPrompt).not.toHaveBeenCalled()
    expect(readSession(id).status).toBe('needs_input')
  })

  it('never closes one in the middle of a turn', async () => {
    const id = 'dddddddd-3333-0000-0000-000000000003'
    const { mgr, adapter, closeDialog } = setup(id, 'running', true)
    await expect(mgr.sendInput(id, 'go')).rejects.toThrow('middle of a turn')
    expect(closeDialog).not.toHaveBeenCalled()
    expect(adapter.sendPrompt).not.toHaveBeenCalled()
  })
})
