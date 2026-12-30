import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { SessionManager, SessionStartingError, SessionRefError } from '../src/domain/session-manager.js'
import { SessionNameInvalidError, SessionNameTakenError } from '../src/domain/session-names.js'
import { AdapterRegistry } from '../src/adapters/registry.js'
import type { AgentAdapter, PendingPrompt, SessionMetadata, SpawnConfig } from '@agent-hq-orchestron/shared'

let tmpDir: string
let jsonl: string
let handles = 0

function makeAdapter(over?: Partial<AgentAdapter>): AgentAdapter {
  const handle = async () => ({
    tmuxName: `mock-${++handles}`,
    claudeUuid: '00000000-0000-0000-0000-000000000001',
    jsonlPath: jsonl,
  })
  return {
    name: 'mock',
    spawn: vi.fn(handle),
    resume: vi.fn(handle),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    waitTuiReady: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    ...over,
  }
}

function makeManager(adapter = makeAdapter(), instanceLabel?: string) {
  const registry = new AdapterRegistry()
  registry.register('claude', adapter)
  return new SessionManager({ dataDir: tmpDir, maxConcurrent: 20, instanceLabel }, registry)
}

const spawnCfg = (over: Partial<SpawnConfig> = {}): SpawnConfig => ({
  projectId: 'p1', agentType: 'claude', initialPrompt: 'hi', workspace: tmpDir, ...over,
})

const recordPath = (id: string) => path.join(tmpDir, 'sessions', `${id}.json`)
const read = (id: string) => JSON.parse(fs.readFileSync(recordPath(id), 'utf8')) as SessionMetadata

function seed(id: string, over: Partial<SessionMetadata> = {}): string {
  fs.mkdirSync(path.join(tmpDir, 'sessions'), { recursive: true })
  const now = new Date().toISOString()
  fs.writeFileSync(recordPath(id), JSON.stringify({
    id, projectId: 'p1', agentType: 'claude', status: 'idle', useTmux: true, tmuxName: 'mock',
    claudeSessionUuid: '00000000-0000-0000-0000-000000000001', jsonlPath: jsonl, initialPrompt: 'hi',
    finalResponse: null, tokenUsage: null, costUsd: null, startedAt: now, endedAt: null,
    detached: false, parentSessionId: null, metadata: {}, ...over,
  } satisfies SessionMetadata))
  return id
}

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'bbbbbbbb-0000-4000-8000-000000000002'

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'names-test-'))
  jsonl = path.join(tmpDir, 'transcript.jsonl')
  fs.writeFileSync(jsonl, '')
})
afterEach(async () => {
  // Let fire-and-forget spawn completions finish writing before the dir goes.
  await new Promise((r) => setTimeout(r, 50))
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('spawning with a name', () => {
  it('stores the name and resolves it back to the session', async () => {
    const mgr = makeManager()
    const s = await mgr.spawn(spawnCfg({ name: 'Tax Report' }))
    expect(s.name).toBe('Tax-Report')
    expect(await mgr.resolveRef('tax report')).toBe(s.id)
    expect(await mgr.resolveRef(s.id)).toBe(s.id)
  })

  it('applies the instance label, and finds the session with or without it', async () => {
    const mgr = makeManager(undefined, 'vps')
    const s = await mgr.spawn(spawnCfg({ name: 'report' }))
    expect(s.name).toBe('vps-report')
    expect(await mgr.resolveRef('report')).toBe(s.id)
    expect(await mgr.resolveRef('vps-report')).toBe(s.id)
  })

  it('lets one of two simultaneous spawns have the name, and starts no process for the other', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    // Different parents, so the per-parent spawn lock does not serialise them.
    const results = await Promise.allSettled([
      mgr.spawn(spawnCfg({ name: 'report', parentSessionId: seed(A) })),
      mgr.spawn(spawnCfg({ name: 'REPORT', parentSessionId: seed(B) })),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(lost.reason).toBeInstanceOf(SessionNameTakenError)
    expect(adapter.spawn).toHaveBeenCalledTimes(1)
  })

  it('gives the name back when the process never started', async () => {
    const spawn = vi.fn().mockRejectedValueOnce(new Error('tmux missing'))
    const adapter = makeAdapter()
    const working = adapter.spawn
    spawn.mockImplementation(working)
    const mgr = makeManager({ ...adapter, spawn })
    await expect(mgr.spawn(spawnCfg({ name: 'report' }))).rejects.toThrow('tmux missing')
    expect((await mgr.spawn(spawnCfg({ name: 'report' }))).name).toBe('report')
  })

  it('refuses a bad name before starting anything', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    await expect(mgr.spawn(spawnCfg({ name: '../x' }))).rejects.toBeInstanceOf(SessionNameInvalidError)
    expect(adapter.spawn).not.toHaveBeenCalled()
  })

  it('still spawns without a name', async () => {
    const s = await makeManager().spawn(spawnCfg())
    expect(read(s.id)).not.toHaveProperty('name')
    expect(fs.existsSync(path.join(tmpDir, 'session-names.json'))).toBe(false)
  })
})

describe('a name is spent for good', () => {
  it('stays with an archived session, which reopens under it', async () => {
    const mgr = makeManager()
    await mgr.rename(seed(A), 'report')
    await mgr.archive(A)
    await expect(mgr.spawn(spawnCfg({ name: 'report' }))).rejects.toBeInstanceOf(SessionNameTakenError)
    const reopened = await mgr.reopen(await mgr.resolveRef('report'), tmpDir)
    expect(reopened).toMatchObject({ id: A, name: 'report' })
  })

  it('is not freed by deleting the record', async () => {
    const mgr = makeManager()
    await mgr.rename(seed(A, { status: 'succeeded' }), 'report')
    await mgr.deleteRecord(A)
    await expect(mgr.resolveRef('report')).rejects.toThrow('was deleted')
    await expect(mgr.spawn(spawnCfg({ name: 'report' }))).rejects.toBeInstanceOf(SessionNameTakenError)
  })

  it('is not freed by a rename, except for the session that had it', async () => {
    const mgr = makeManager()
    await mgr.rename(seed(A), 'first')
    await mgr.rename(A, 'second')
    await expect(mgr.resolveRef('first')).rejects.toThrow('is now called "second"')
    await expect(mgr.rename(seed(B), 'first')).rejects.toBeInstanceOf(SessionNameTakenError)
    expect((await mgr.rename(A, 'first')).name).toBe('first')
    expect(await mgr.resolveRef('first')).toBe(A)
  })

  it('survives a restart', async () => {
    await makeManager().rename(seed(A), 'report')
    const restarted = makeManager()
    expect(await restarted.resolveRef('report')).toBe(A)
    await expect(restarted.rename(seed(B), 'report')).rejects.toBeInstanceOf(SessionNameTakenError)
  })

  it('is recovered from the session records when the ledger is lost', async () => {
    await makeManager().rename(seed(A), 'report')
    for (const f of fs.readdirSync(tmpDir)) if (f.startsWith('session-names')) fs.rmSync(path.join(tmpDir, f))
    const mgr = makeManager()
    expect(await mgr.resolveRef('report')).toBe(A)
    await expect(mgr.rename(seed(B), 'report')).rejects.toBeInstanceOf(SessionNameTakenError)
  })
})

describe('renaming', () => {
  it('names a record written before names existed, leaving the rest alone', async () => {
    const before = read(seed(A))
    await makeManager().rename(A, 'report')
    expect(read(A)).toEqual({ ...before, name: 'report' })
  })

  it.each(['spawning', 'waiting'] as const)('is refused while %s, without spending the name', async (status) => {
    const mgr = makeManager()
    seed(A, { status })
    await expect(mgr.rename(A, 'report')).rejects.toBeInstanceOf(SessionStartingError)
    expect((await mgr.rename(seed(B), 'report')).name).toBe('report')
  })

  it('is not undone by a wake-up that was already under way', async () => {
    let ready!: () => void
    const waitTuiReady = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { ready = r }))
      .mockResolvedValue(undefined)
    const mgr = makeManager(makeAdapter({ waitTuiReady }))
    mgr.setProjectResolver(async () => ({ path: tmpDir }))
    seed(A, { status: 'sleeping' })
    const sent = mgr.sendInput(A, 'go')
    await vi.waitFor(() => expect(waitTuiReady).toHaveBeenCalled())
    await mgr.rename(A, 'report')
    ready()
    await sent
    expect(read(A).name).toBe('report')
  })

  it('is not undone by a prompt that goes into the queue, or a dialog that is noticed, at the same moment', async () => {
    let typing = 0
    const mgr = makeManager(makeAdapter({ sendPrompt: vi.fn(() => new Promise<void>((r) => { setTimeout(r, typing) })) }))
    seed(A, { status: 'running' })
    const dialog = { kind: 'selector', title: 'Proceed?', options: ['Yes', 'No'], capturedAt: '' } as unknown as PendingPrompt
    for (let i = 0; i < 40; i++) {
      typing = i % 20
      const noticed = new Promise((r) => { setTimeout(r, typing) }).then(() => mgr.setPendingPrompt(A, i % 2 ? null : dialog))
      await Promise.all([mgr.sendInput(A, 'go'), mgr.rename(A, `report-${i}`), noticed])
      expect(read(A).name).toBe(`report-${i}`)
    }
  })

  it('is not undone by a metadata edit at the same moment', async () => {
    const mgr = makeManager()
    seed(A)
    await Promise.all([mgr.updateMetadata(A, { keepAwake: true }), mgr.rename(A, 'report'), mgr.updateMetadata(A, { keepAwake: false })])
    expect(read(A)).toMatchObject({ name: 'report', keepAwake: false })
  })
})

describe('fork, respawn and adopt', () => {
  it('a fork gets its own name, or none', async () => {
    const mgr = makeManager()
    await mgr.rename(seed(A, { status: 'succeeded' }), 'report')
    expect((await mgr.clone(A, { workspace: tmpDir })).name).toBeUndefined()
    expect((await mgr.clone(A, { workspace: tmpDir, name: 'report-b' })).name).toBe('report-b')
    await expect(mgr.clone(A, { workspace: tmpDir, name: 'report' })).rejects.toBeInstanceOf(SessionNameTakenError)
    expect(await mgr.resolveRef('report')).toBe(A)
  })

  it('a respawn keeps the name', async () => {
    const mgr = makeManager()
    await mgr.rename(seed(A, { status: 'failed' }), 'report')
    expect((await mgr.respawn(A, tmpDir)).name).toBe('report')
  })

  it('an adopted session can be named', async () => {
    const harnessSessionId = '12345678-0000-4000-8000-00000000abcd'
    const configDir = path.join(tmpDir, 'claude')
    const { claudeTranscriptPath } = await import('../src/adapters/claude.js')
    const transcript = claudeTranscriptPath(tmpDir, configDir, harnessSessionId)
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    fs.writeFileSync(transcript, '')
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    const s = await mgr.adopt({ projectId: 'p1', agentType: 'claude', workspace: tmpDir, configDir, harnessSessionId, name: 'old one' })
    expect(read(s.id).name).toBe('old-one')
    expect(adapter.resume).toHaveBeenCalledWith(harnessSessionId, expect.objectContaining({ name: 'old-one' }))
  })
})

describe('resolving', () => {
  it('never matches part of a name', async () => {
    const mgr = makeManager()
    await mgr.rename(seed(A), 'report-final')
    await expect(mgr.resolveRef('report')).rejects.toBeInstanceOf(SessionRefError)
  })
})

describe('the agent gets the same name', () => {
  const passed = (fn: unknown, call = 0) => (vi.mocked(fn as () => void).mock.calls[call]!.at(-1) as unknown as { name?: string }).name
  const paneDied = () => vi.fn().mockRejectedValueOnce(new Error("can't find pane")).mockResolvedValue(undefined)

  it('on spawn, and again when the first process dies at boot', async () => {
    const adapter = makeAdapter({ waitTuiReady: paneDied() })
    await makeManager(adapter, 'vps').spawn(spawnCfg({ name: 'report' }))
    await vi.waitFor(() => expect(adapter.spawn).toHaveBeenCalledTimes(2))
    expect([passed(adapter.spawn, 0), passed(adapter.spawn, 1)]).toEqual(['vps-report', 'vps-report'])
  })

  it('on reopen and its retry', async () => {
    const adapter = makeAdapter({ waitTuiReady: paneDied() })
    const mgr = makeManager(adapter)
    seed(A, { status: 'succeeded', name: 'report' })
    await mgr.reopen(A, tmpDir)
    await vi.waitFor(() => expect(adapter.resume).toHaveBeenCalledTimes(2))
    expect([passed(adapter.resume, 0), passed(adapter.resume, 1)]).toEqual(['report', 'report'])
  })

  it('on respawn', async () => {
    const adapter = makeAdapter()
    await makeManager(adapter).respawn(seed(A, { status: 'failed', name: 'report' }), tmpDir)
    expect(passed(adapter.spawn)).toBe('report')
  })

  it('on wake-up', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    mgr.setProjectResolver(async () => ({ path: tmpDir }))
    await mgr.sendInput(seed(A, { status: 'sleeping', name: 'report' }), 'go')
    expect(passed(adapter.resume)).toBe('report')
  })

  it('on every headless turn', async () => {
    const adapter = makeAdapter({ awaitHeadlessExit: vi.fn().mockResolvedValue({ exitCode: 0 }) })
    const mgr = makeManager(adapter)
    mgr.setProjectResolver(async () => ({ path: tmpDir }))
    await mgr.sendInput(seed(A, { useTmux: false, tmuxName: '', name: 'report' }), 'go')
    expect(passed(adapter.resume)).toBe('report')
  })

  it('on a fork: its own, never the source’s', async () => {
    const adapter = makeAdapter()
    const mgr = makeManager(adapter)
    seed(A, { status: 'succeeded', name: 'report' })
    await mgr.clone(A, { workspace: tmpDir, name: 'report-b' })
    await mgr.clone(A, { workspace: tmpDir })
    expect([passed(adapter.resume, 0), passed(adapter.resume, 1)]).toEqual(['report-b', undefined])
  })
})

describe('renaming a session with a live agent', () => {
  it.each(['idle', 'needs_input', 'running', 'busy'] as const)('tells the agent while %s, using the stored name, and leaves the status alone', async (status) => {
    const rename = vi.fn().mockResolvedValue(true)
    const renamed = await makeManager(makeAdapter({ rename }), 'vps').rename(seed(A, { status }), 'report')
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ tmuxName: 'mock' }), 'vps-report')
    expect(renamed).not.toHaveProperty('renamePending')
    expect(read(A)).toMatchObject({ name: 'vps-report', status })
  })

  it.each([
    ['the agent refuses', { rename: vi.fn().mockResolvedValue(false) }, {}],
    ['typing fails', { rename: vi.fn().mockRejectedValue(new Error('no pane')) }, {}],
    ['a dialog is open', { rename: vi.fn().mockResolvedValue(true) }, { pendingPrompt: { question: 'Proceed?', options: [], detectedAt: '' } }],
  ])('still renames, and says so, when %s', async (_, over, record) => {
    const renamed = await makeManager(makeAdapter(over)).rename(seed(A, record as unknown as Partial<SessionMetadata>), 'report')
    expect(renamed).toMatchObject({ name: 'report', renamePending: true })
    expect(read(A)).not.toHaveProperty('renamePending')
  })

  it.each([
    ['sleeping', { status: 'sleeping' }], ['archived', { status: 'succeeded' }], ['headless', { useTmux: false }],
    ['working headless', { useTmux: false, status: 'running' }],
  ] as const)('types nothing into a %s session', async (_, over) => {
    const rename = vi.fn().mockResolvedValue(true)
    const renamed = await makeManager(makeAdapter({ rename })).rename(seed(A, over), 'report')
    expect(rename).not.toHaveBeenCalled()
    expect(renamed).not.toHaveProperty('renamePending')
  })
})
