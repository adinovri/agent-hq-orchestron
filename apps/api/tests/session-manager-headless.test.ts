import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { SessionManager } from '../src/domain/session-manager.js'
import { AdapterRegistry } from '../src/adapters/registry.js'
import type { AgentAdapter, TmuxHandle, HeadlessResult, SessionMetadata } from '@agent-hq-orchestron/shared'

let tmpDir: string

/** Adapter that returns a headless handle and lets the test control when —
 *  and with what — the run finishes. */
function makeHeadlessAdapter(result: HeadlessResult, opts?: { agentType?: 'claude' | 'codex' }) {
  let releaseExit: () => void = () => {}
  const gate = new Promise<void>((r) => { releaseExit = r })
  const adapter: AgentAdapter & {
    spawn: ReturnType<typeof vi.fn>
    kill: ReturnType<typeof vi.fn>
    sendPrompt: ReturnType<typeof vi.fn>
    waitTuiReady: ReturnType<typeof vi.fn>
    awaitHeadlessExit: ReturnType<typeof vi.fn>
  } = {
    name: opts?.agentType ?? 'claude',
    spawn: vi.fn(async (): Promise<TmuxHandle> => ({
      tmuxName: 'headless-abc12345',
      claudeUuid: opts?.agentType === 'codex' ? '' : 'claude-uuid-1',
      jsonlPath: opts?.agentType === 'codex' ? '' : '/tmp/claude-uuid-1.jsonl',
      headless: true,
    })),
    resume: vi.fn(),
    sendPrompt: vi.fn(),
    waitTuiReady: vi.fn(),
    kill: vi.fn().mockResolvedValue(undefined),
    awaitHeadlessExit: vi.fn(async () => { await gate; return result }),
  }
  return { adapter, releaseExit: () => releaseExit() }
}

function makeManager(adapter: AgentAdapter, maxConcurrent = 3) {
  const registry = new AdapterRegistry()
  registry.register('claude', adapter)
  registry.register('codex', adapter)
  return new SessionManager({ dataDir: tmpDir, maxConcurrent }, registry)
}

const baseSpawn = {
  projectId: 'proj-1',
  agentType: 'claude' as const,
  initialPrompt: 'hello',
  workspace: '/tmp/ws',
}

/** Poll the record until `pred` holds, so tests don't race the fire-and-forget
 *  completeSpawn. Fails loudly rather than hanging. */
async function waitForRecord(
  mgr: SessionManager,
  id: string,
  pred: (s: SessionMetadata) => boolean,
  label: string,
): Promise<SessionMetadata> {
  const deadline = Date.now() + 3_000
  let last: SessionMetadata | undefined
  while (Date.now() < deadline) {
    last = (await mgr.list()).find((s) => s.id === id)
    if (last && pred(last)) return last
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`timed out waiting for ${label}; last status=${last?.status}`)
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mgr-headless-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('SessionManager — useTmux resolution', () => {
  it('records useTmux true and spawns tmux when the field is absent', async () => {
    // The defensive default. A payload with no field must never become
    // headless, or every legacy caller silently changes behaviour.
    const { adapter } = makeHeadlessAdapter({ exitCode: 0 })
    adapter.spawn.mockResolvedValue({ tmuxName: 't', claudeUuid: 'u', jsonlPath: '/tmp/u.jsonl' })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn(baseSpawn)
    expect(s.useTmux).toBe(true)
    expect(adapter.spawn.mock.calls[0]![0]!.useTmux).toBe(true)
  })

  it('passes useTmux false straight through to the adapter', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    expect(s.useTmux).toBe(false)
    expect(adapter.spawn.mock.calls[0]![0]!.useTmux).toBe(false)
    releaseExit()
  })

  it('persists cwdSlug so the transcript path can be rebuilt later', async () => {
    const { adapter } = makeHeadlessAdapter({ exitCode: 0 })
    adapter.spawn.mockResolvedValue({ tmuxName: 't', claudeUuid: 'u', jsonlPath: '/tmp/u.jsonl' })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, workspace: '/home/me/repo' })
    expect(s.cwdSlug).toBe('-home-me-repo')
  })
})

describe('SessionManager — headless lifecycle', () => {
  it('goes spawning -> running -> idle without waiting for a TUI', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({
      exitCode: 0,
      finalResponse: 'done',
      costUsd: 0.5,
      tokenUsage: { input: 1, output: 2 },
    })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    expect(s.status).toBe('spawning')

    await waitForRecord(mgr, s.id, (r) => r.status === 'running', 'running')
    releaseExit()
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')

    // Never went through 'waiting', and neither TUI step was invoked.
    expect(adapter.waitTuiReady).not.toHaveBeenCalled()
    expect(adapter.sendPrompt).not.toHaveBeenCalled()
    expect(done.finalResponse).toBe('done')
    expect(done.costUsd).toBe(0.5)
    expect(done.tokenUsage).toEqual({ input: 1, output: 2 })
    // `idle` is not terminal, so endedAt stays null — the session is alive
    // and waiting for the next turn. Phase 1 landed on `succeeded` here and
    // stamped endedAt; that conflated process exit with user-done.
    expect(done.endedAt).toBeNull()
  })

  it('lands needs_input when the turn returns a structured inquiry', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({
      exitCode: 0,
      finalResponse: JSON.stringify({
        summary: 'Blocked on the target environment.',
        inquiry: {
          message: 'Which environment?',
          fields: [{ name: 'env', label: 'Environment', type: 'choice', options: ['dev', 'prod'] }],
        },
      }),
    })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const asked = await waitForRecord(mgr, s.id, (r) => r.status === 'needs_input', 'needs_input')
    expect(asked.pendingInquiry?.message).toBe('Which environment?')
    expect(asked.pendingInquiry?.fields[0]?.options).toEqual(['dev', 'prod'])
    // finalResponse carries the summary, not the raw JSON envelope.
    expect(asked.finalResponse).toBe('Blocked on the target environment.')
  })

  it('lands idle when the inquiry only exists because enforcement coerced it (NF17)', async () => {
    // Measured: prompt `Remember the number 47. Reply with just: ok.`, prose
    // reply `ok`, then Claude Code's `[structured-output-enforce]` nudge, then
    // a document whose `inquiry` the model invented to have something to put
    // in the slot. This session had fully answered; parking it in
    // `needs_input` left an operator chasing a question nobody asked, and it
    // happened to an unattended scheduled run too.
    const { adapter, releaseExit } = makeHeadlessAdapter({
      exitCode: 0,
      enforceNudged: true,
      preNudgeAssistantText: 'ok',
      finalResponse: JSON.stringify({
        summary: 'Ready to assist with your request',
        inquiry: {
          message: "I'm ready to help. What would you like me to do?",
          fields: [{ name: 'task', label: 'What should I do?', type: 'text', options: null }],
        },
      }),
    })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    expect(done.status).toBe('idle')
    expect(done.pendingInquiry).toBeNull()
    // The summary is still recorded — the turn's output is not the casualty,
    // only the claim that someone has to answer it.
    expect(done.finalResponse).toBe('Ready to assist with your request')
  })

  it('still lands needs_input when the nudged model had asked in prose first', async () => {
    // Same coercion, opposite provenance: the model wanted input and merely
    // forgot the tool call. Dropping this one would be the real regression.
    const { adapter, releaseExit } = makeHeadlessAdapter({
      exitCode: 0,
      enforceNudged: true,
      preNudgeAssistantText: 'I found two candidates. Which one should I patch?',
      finalResponse: JSON.stringify({
        summary: 'Blocked on which candidate to patch.',
        inquiry: {
          message: 'Which candidate should I patch?',
          fields: [{ name: 'which', label: 'Candidate', type: 'choice', options: ['a', 'b'] }],
        },
      }),
    })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const asked = await waitForRecord(mgr, s.id, (r) => r.status === 'needs_input', 'needs_input')
    expect(asked.pendingInquiry?.message).toBe('Which candidate should I patch?')
  })

  it('believes an inquiry from a harness that reports no nudge at all', async () => {
    // Codex never emits the enforce nudge, so the provenance fields are
    // absent on every one of its turns. Absent must not read as coerced.
    const { adapter, releaseExit } = makeHeadlessAdapter(
      {
        exitCode: 0,
        sessionId: 'thread-1',
        finalResponse: JSON.stringify({
          summary: 'Need the env.',
          inquiry: {
            message: 'Which environment?',
            fields: [{ name: 'env', label: 'Environment', type: 'text', options: null }],
          },
        }),
      },
      { agentType: 'codex' },
    )
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, agentType: 'codex', useTmux: false })
    releaseExit()
    const asked = await waitForRecord(mgr, s.id, (r) => r.status === 'needs_input', 'needs_input')
    expect(asked.pendingInquiry?.message).toBe('Which environment?')
  })

  it('lands idle when the structured result carries no inquiry', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({
      exitCode: 0,
      finalResponse: JSON.stringify({ summary: 'All done.', inquiry: null }),
    })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    expect(done.finalResponse).toBe('All done.')
    expect(done.pendingInquiry).toBeNull()
  })

  it('keeps a plain-text final response intact when the model ignores the schema', async () => {
    // Structured output is a request, not a guarantee. Prose must survive.
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0, finalResponse: 'just prose' })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    expect(done.finalResponse).toBe('just prose')
    expect(done.pendingInquiry).toBeNull()
  })

  it('marks a non-zero exit failed and keeps the stderr as the reason', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 1, stderr: 'Invalid API key' })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const failed = await waitForRecord(mgr, s.id, (r) => r.status === 'failed', 'failed')
    expect(failed.failureReason).toContain('Invalid API key')
  })

  it('treats a signal kill (null exit code) as a failure', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: null })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    const failed = await waitForRecord(mgr, s.id, (r) => r.status === 'failed', 'failed')
    expect(failed.failureReason).toContain('signal')
  })

  it('adopts the codex thread id reported by the run', async () => {
    // codex exec mints the id itself; without this the record has no
    // resumable id and no way to locate the rollout file.
    const { adapter, releaseExit } = makeHeadlessAdapter(
      { exitCode: 0, sessionId: 'thread-xyz' },
      { agentType: 'codex' },
    )
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, agentType: 'codex', useTmux: false })
    expect(s.claudeSessionUuid).toBe('')
    releaseExit()
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    expect(done.claudeSessionUuid).toBe('thread-xyz')
  })

  it('leaves a killed session killed instead of overwriting it on exit', async () => {
    // Kill lands while the child is still running. The exit handler must not
    // then attempt killed -> failed, which the state machine rejects.
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: null })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await waitForRecord(mgr, s.id, (r) => r.status === 'running', 'running')

    const killed = await mgr.kill(s.id)
    expect(killed.status).toBe('killed')
    // adapter.kill must receive a headless handle, or a tmux kill is sent at
    // a process that then never gets reaped.
    expect(adapter.kill.mock.calls[0]![0]!.headless).toBe(true)

    releaseExit()
    await new Promise((r) => setTimeout(r, 100))
    const after = (await mgr.list()).find((x) => x.id === s.id)!
    expect(after.status).toBe('killed')
  })

  it('is swept to a symbolic sleeping state, releasing nothing', async () => {
    // Headless sleeps for the dashboard's sake, not to free a resource:
    // between turns there is no tmux and no child. The sweep must move the
    // record and do nothing else — a kill here aims at an already-reaped pid.
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    // idleTimeoutMs of 1ms — asleep almost at once, same as tmux would be.
    const registry = new AdapterRegistry()
    registry.register('claude', adapter)
    const mgr = new SessionManager({ dataDir: tmpDir, maxConcurrent: 3, idleTimeoutMs: 1 }, registry)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    // Not waiting for `idle` first: at 1ms it can come and go between two polls.
    await waitForRecord(mgr, s.id, (r) => r.status === 'sleeping', 'symbolic sleeping')
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('releases its pool slot as soon as the turn ends, without going terminal', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter, 1)
    const first = await mgr.spawn({ ...baseSpawn, useTmux: false })
    // Cap of 1 — a second spawn is refused while the first is mid-turn.
    await expect(mgr.spawn({ ...baseSpawn, useTmux: false })).rejects.toThrow(/pool is full/i)

    releaseExit()
    await waitForRecord(mgr, first.id, (r) => r.status === 'idle', 'idle')
    // An idle headless session holds no process, so it must not keep
    // occupying the slot the way an idle tmux session does.
    await expect(mgr.spawn({ ...baseSpawn, useTmux: false })).resolves.toBeTruthy()
  })

  it('does not count a sleeping headless session against the pool cap', async () => {
    // Sleeping was already exempt for every mode (it is in countActiveSessions'
    // NON_LIVE list), and it has to stay that way here for the same reason
    // `idle` is exempt: the sweep released nothing, so there is nothing left
    // holding a slot. Pinned so a future cap change cannot quietly make a pile
    // of dormant one-shots block new spawns.
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const registry = new AdapterRegistry()
    registry.register('claude', adapter)
    const mgr = new SessionManager({ dataDir: tmpDir, maxConcurrent: 1, idleTimeoutMs: 1 }, registry)
    const first = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    await waitForRecord(mgr, first.id, (r) => r.status === 'sleeping', 'sleeping')
    await expect(mgr.spawn({ ...baseSpawn, useTmux: false })).resolves.toBeTruthy()
  })

  it('still kills the tmux window when a TMUX session is swept to sleeping', async () => {
    // The counterpart to the symbolic sweep above: for tmux the sleep IS the
    // release, and arming both modes must not have turned that into a no-op.
    const { adapter } = makeHeadlessAdapter({ exitCode: 0 })
    adapter.spawn.mockResolvedValue({ tmuxName: 't1', claudeUuid: 'u1', jsonlPath: '/tmp/u1.jsonl' })
    const registry = new AdapterRegistry()
    registry.register('claude', adapter)
    const mgr = new SessionManager({ dataDir: tmpDir, maxConcurrent: 3, idleTimeoutMs: 1 }, registry)
    const s = await mgr.spawn(baseSpawn)
    await mgr.transition(s.id, 'waiting')
    await mgr.transition(s.id, 'running')
    await mgr.transition(s.id, 'idle')
    await waitForRecord(mgr, s.id, (r) => r.status === 'sleeping', 'tmux sleeping')
    expect(adapter.kill).toHaveBeenCalled()
    // And with a tmux handle — a headless one would leave the window behind.
    expect(adapter.kill.mock.calls[0]![0]!.headless).toBe(false)
  })

  it('still counts an idle TMUX session against the pool cap', async () => {
    // The counterpart to the test above — the exemption must be scoped to
    // headless, not applied to every idle session.
    const { adapter } = makeHeadlessAdapter({ exitCode: 0 })
    adapter.spawn.mockResolvedValue({ tmuxName: 't1', claudeUuid: 'u1', jsonlPath: '/tmp/u1.jsonl' })
    const mgr = makeManager(adapter, 1)
    const first = await mgr.spawn(baseSpawn)
    await mgr.transition(first.id, 'waiting')
    await mgr.transition(first.id, 'running')
    await mgr.transition(first.id, 'idle')
    await expect(mgr.spawn(baseSpawn)).rejects.toThrow(/pool is full/i)
  })
})

describe('SessionManager — headless guards', () => {
  async function runToIdle() {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    return { mgr, adapter, id: s.id }
  }

  it('needs a project resolver before it can run a follow-up turn', async () => {
    // A headless follow-up has to look up the workspace to spawn its child
    // in. The resolver is optional on SessionManager so unit tests need not
    // build a ProjectRegistry, which makes this reachable rather than
    // theoretical — it should say so plainly instead of failing deeper in.
    const { mgr, id } = await runToIdle()
    await expect(mgr.sendInput(id, 'more')).rejects.toThrow(/project resolver/i)
  })

  it('still refuses reopen on a session that never wrote a transcript', async () => {
    // The gate that remains: `--resume` needs something on disk to load.
    // (The Phase 1 gate on the session's *mode* is gone — see the cross-mode
    // suite in session-manager-crossmode.test.ts.)
    const { mgr, id } = await runToIdle()
    await mgr.kill(id)
    await expect(mgr.reopen(id, '/tmp/ws')).rejects.toThrow(/no transcript on disk/i)
  })

  it('still refuses fork on a session that never wrote a transcript', async () => {
    const { mgr, id } = await runToIdle()
    await expect(mgr.clone(id, { workspace: '/tmp/ws' })).rejects.toThrow(/no transcript on disk/i)
  })

  it('interrupts a live turn by signalling the child, landing idle not failed', async () => {
    // The child is SIGTERMed, so it exits by signal — which on its own reads
    // as a failure. The interrupt marker is what says "deliberate".
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: null })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await waitForRecord(mgr, s.id, (r) => r.status === 'running', 'running')

    await mgr.interrupt(s.id)
    expect(adapter.kill).toHaveBeenCalled()
    expect(adapter.kill.mock.calls[0]![0]!.headless).toBe(true)

    releaseExit()
    const after = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    expect(after.failureReason).toBeUndefined()
    // Still alive and resumable — the session outlives the interrupted turn.
    expect(after.endedAt).toBeNull()
  })

  it('treats interrupt between turns as a no-op', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    const same = await mgr.interrupt(s.id)
    expect(same.status).toBe('idle')
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('refuses a useTmux edit mid-turn and at rest, for different reasons', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await waitForRecord(mgr, s.id, (r) => r.status === 'running', 'running')
    // Mid-turn: nothing is editable at all — the mode is baked into the argv
    // of a process that is running right now.
    await expect(mgr.updateMetadata(s.id, { useTmux: true })).rejects.toThrow(/Cannot edit/i)

    releaseExit()
    await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    // At rest: the record is editable, but not into the other mode. The next
    // turn here comes from sendInput, which would read useTmux=true and drive
    // the tmux path against a spent headless handle — a session stuck
    // `running` behind no process. Reopen / Fork / Respawn own that change
    // because they actually spawn.
    await expect(mgr.updateMetadata(s.id, { useTmux: true }))
      .rejects.toThrow(/Cannot change mode from metadata edit at idle/i)
    const still = (await mgr.list()).find((r) => r.id === s.id)
    expect(still?.useTmux).toBe(false)
  })

  it('still edits model and effort on a headless session at rest', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await waitForRecord(mgr, s.id, (r) => r.status === 'running', 'running')
    releaseExit()
    await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')

    // The mode lock is scoped to the mode. Everything the pencil was opened
    // for in the first place still goes through, and the mode is untouched.
    const patched = await mgr.updateMetadata(s.id, { model: 'claude-opus-5', effort: 'high' })
    expect(patched.model).toBe('claude-opus-5')
    expect(patched.effort).toBe('high')
    expect(patched.useTmux).toBe(false)
  })

  it('refuses a useTmux edit at needs_input too', async () => {
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await waitForRecord(mgr, s.id, (r) => r.status === 'running', 'running')
    releaseExit()
    await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    await mgr.transition(s.id, 'needs_input')

    // `needs_input` is the other resting state — an inquiry is waiting on the
    // user. Same reasoning, same refusal.
    await expect(mgr.updateMetadata(s.id, { useTmux: true }))
      .rejects.toThrow(/Cannot change mode from metadata edit at needs_input/i)
    // And the rest of the patch is still available while it waits.
    const patched = await mgr.updateMetadata(s.id, { model: 'claude-sonnet-5' })
    expect(patched.model).toBe('claude-sonnet-5')
  })

  it('refuses a useTmux edit on a headless session that has gone to sleep', async () => {
    // Symbolic sleeping opened this door from the other side: `sleeping` is in
    // updateMetadata's EDITABLE list, which was written for tmux — where the
    // sleep really did release the window, so the next send has to spawn and
    // the new mode becomes real. A headless sleep releases nothing and wakes
    // without a spawn, so a flip to tmux here would hand the next input to the
    // cold-start branch, resuming a transcript the TUI never created.
    const { adapter, releaseExit } = makeHeadlessAdapter({ exitCode: 0 })
    const registry = new AdapterRegistry()
    registry.register('claude', adapter)
    const mgr = new SessionManager({ dataDir: tmpDir, maxConcurrent: 3, idleTimeoutMs: 1 }, registry)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    releaseExit()
    await waitForRecord(mgr, s.id, (r) => r.status === 'sleeping', 'sleeping')

    await expect(mgr.updateMetadata(s.id, { useTmux: true }))
      .rejects.toThrow(/Cannot change mode from metadata edit at sleeping/i)
    const still = (await mgr.list()).find((r) => r.id === s.id)
    expect(still?.useTmux).toBe(false)
    // Model/effort are still editable there — the lock is scoped to the mode.
    const patched = await mgr.updateMetadata(s.id, { model: 'claude-opus-5' })
    expect(patched.model).toBe('claude-opus-5')
  })

  it('still refuses a metadata edit on an idle TMUX session', async () => {
    const { adapter } = makeHeadlessAdapter({ exitCode: 0 })
    adapter.spawn.mockResolvedValue({ tmuxName: 't1', claudeUuid: 'u1', jsonlPath: '/tmp/u1.jsonl' })
    const mgr = makeManager(adapter)
    const s = await mgr.spawn(baseSpawn)
    await mgr.transition(s.id, 'waiting')
    await mgr.transition(s.id, 'running')
    await mgr.transition(s.id, 'idle')
    await expect(mgr.updateMetadata(s.id, { model: 'x' })).rejects.toThrow(/Cannot edit/i)
  })
})

describe('SessionManager — headless cost accounting (F7)', () => {
  /** Adapter that finishes one turn per `releaseTurn()`, handing back the next
   *  result in the queue. The shared helper's gate is one-shot, which is fine
   *  for a single turn and useless for the thing under test here. */
  function makeMultiTurnAdapter(results: HeadlessResult[]) {
    const gates: Array<() => void> = []
    let turn = 0
    const handle: TmuxHandle = {
      tmuxName: 'headless-abc12345',
      claudeUuid: 'claude-uuid-1',
      jsonlPath: '/tmp/claude-uuid-1.jsonl',
      headless: true,
    }
    const adapter: AgentAdapter = {
      name: 'claude',
      spawn: vi.fn(async () => handle),
      resume: vi.fn(async () => handle),
      sendPrompt: vi.fn(),
      waitTuiReady: vi.fn(),
      kill: vi.fn().mockResolvedValue(undefined),
      awaitHeadlessExit: vi.fn(async () => {
        const mine = turn++
        await new Promise<void>((r) => { gates[mine] = r })
        return results[mine]!
      }),
    }
    const releaseTurn = async (n: number) => {
      // The gate is registered inside awaitHeadlessExit, which the manager
      // calls detached, so the test can arrive first.
      const deadline = Date.now() + 3_000
      while (!gates[n] && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
      gates[n]!()
    }
    return { adapter, releaseTurn }
  }

  it('adds each turn to the record instead of overwriting it', async () => {
    // The values are the ones the 2026-09-10 sweep observed on session
    // 7062c952: turn 2 came back cheaper than turn 1, and assigning it made
    // the record read 0.0062 for a session that had cost 0.0266.
    const { adapter, releaseTurn } = makeMultiTurnAdapter([
      { exitCode: 0, finalResponse: 'turn one', costUsd: 0.0203927 },
      { exitCode: 0, finalResponse: 'turn two', costUsd: 0.0061577 },
    ])
    const mgr = makeManager(adapter)
    mgr.setProjectResolver(async () => ({ path: '/tmp/ws' }))

    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await releaseTurn(0)
    const afterOne = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle after turn 1')
    expect(afterOne.costUsd).toBeCloseTo(0.0203927, 7)

    await mgr.sendInput(s.id, 'and again')
    await releaseTurn(1)
    const afterTwo = await waitForRecord(
      mgr, s.id,
      (r) => r.status === 'idle' && (r.costUsd ?? 0) > 0.0203927,
      'idle after turn 2',
    )
    expect(afterTwo.costUsd).toBeCloseTo(0.0265504, 7)
  })

  it('starts a turn from zero when the record has never been priced', async () => {
    const { adapter, releaseTurn } = makeMultiTurnAdapter([
      { exitCode: 0, finalResponse: 'only turn', costUsd: 0.5 },
    ])
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await releaseTurn(0)
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    // null + 0.5 must be 0.5, not NaN and not "0.5" — this is the branch that
    // every single-turn session takes.
    expect(done.costUsd).toBe(0.5)
  })

  it('leaves the record unpriced when the turn reported no cost', async () => {
    // A turn that never reported a figure must not invent 0 where null means
    // "not known" — /api/metrics can still price it from the JSONL.
    const { adapter, releaseTurn } = makeMultiTurnAdapter([
      { exitCode: 0, finalResponse: 'no envelope' },
    ])
    const mgr = makeManager(adapter)
    const s = await mgr.spawn({ ...baseSpawn, useTmux: false })
    await releaseTurn(0)
    const done = await waitForRecord(mgr, s.id, (r) => r.status === 'idle', 'idle')
    expect(done.costUsd).toBeNull()
  })
})
