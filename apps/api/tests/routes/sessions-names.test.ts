import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Fastify, { type RouteOptions } from 'fastify'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sessionsPlugin } from '../../src/routes/sessions.js'
import { delegationPlugin } from '../../src/routes/delegation.js'
import { streamPlugin } from '../../src/routes/stream.js'
import { sessionRefPlugin } from '../../src/routes/session-ref.js'
import { SessionManager } from '../../src/domain/session-manager.js'
import { AdapterRegistry } from '../../src/adapters/registry.js'
import { ProjectRegistry } from '../../src/domain/project-registry.js'
import { DelegationTracker } from '../../src/domain/delegation-tracker.js'
import { HookRunner } from '../../src/domain/hook-runner.js'
import { TemplateResolver } from '../../src/domain/template-resolver.js'
import type { AgentAdapter } from '@agent-hq-orchestron/shared'

let tmpDir: string
let app: ReturnType<typeof Fastify>
let manager: SessionManager
let adapter: AgentAdapter
let projectId: string
let routes: RouteOptions[]
/** Set to stop every request right after the names were resolved. */
let seenParams: Array<Record<string, string>> | null

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-names-test-'))
  const jsonlPath = path.join(tmpDir, 't.jsonl')
  fs.writeFileSync(jsonlPath, '')
  let n = 0
  const handle = async () => ({ tmuxName: `m-${++n}`, claudeUuid: '00000000-0000-0000-0000-000000000001', jsonlPath })
  adapter = {
    name: 'mock', spawn: vi.fn(handle), resume: vi.fn(handle),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    waitTuiReady: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
  }
  const adapters = new AdapterRegistry()
  adapters.register('claude', adapter)
  manager = new SessionManager({ dataDir: tmpDir, maxConcurrent: 20, instanceLabel: 'vps' }, adapters)
  const registry = new ProjectRegistry(tmpDir)
  const tracker = new DelegationTracker(tmpDir)
  projectId = (await registry.create({ name: 'Test', path: tmpDir, agentType: 'claude' })).id

  routes = []
  seenParams = null
  app = Fastify({ logger: false })
  app.addHook('onRoute', (r) => { routes.push(r) })
  await app.register(sessionRefPlugin(manager))
  app.addHook('preHandler', async (req, reply) => {
    if (!seenParams) return
    seenParams.push(req.params as Record<string, string>)
    return reply.code(299).send()
  })
  await app.register(sessionsPlugin(manager, new HookRunner({ dataDir: tmpDir }), new TemplateResolver(tmpDir), tracker, registry))
  await app.register(delegationPlugin(tracker, manager))
  await app.register(streamPlugin(manager, tmpDir))
  await app.ready()
})

afterEach(async () => {
  await new Promise((r) => setTimeout(r, 50))
  await app.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

const post = (url: string, payload: Record<string, unknown> = {}) => app.inject({ method: 'POST', url, payload })
const spawn = (over: Record<string, unknown> = {}) => post('/api/sessions', { projectId, prompt: 'hi', ...over })

async function idle(id: string) {
  await vi.waitFor(async () => expect((await app.inject(`/api/sessions/${id}`)).json().status).toBe('running'))
  await manager.transition(id, 'idle')
}

describe('a name works wherever an id does', () => {
  it('on every route that carries a session id', async () => {
    const { id } = (await spawn({ name: 'report' })).json()
    const withRef = routes
      .filter((r) => /:(uuid|rootUuid)/.test(r.url))
      .flatMap((r) => [r.method].flat().filter((m) => m !== 'HEAD').map((method) => ({ method, url: r.url })))
    expect(withRef.length).toBeGreaterThanOrEqual(17)

    for (const { method, url } of withRef) {
      seenParams = []
      const target = url.replace(/:(uuid|rootUuid)/, 'report')
      await app.inject({ method: method as 'GET', url: target })
      const got = seenParams[0] ?? {}
      expect(got['uuid'] ?? got['rootUuid'], `${method} ${url}`).toBe(id)
    }
  })

  it('through a whole life: get, rename, archive, reopen, delete', async () => {
    const { id, name } = (await spawn({ name: 'tax report' })).json()
    expect(name).toBe('vps-tax-report')
    expect((await app.inject('/api/sessions/tax-report')).json().id).toBe(id)

    await idle(id)
    const renamed = await app.inject({ method: 'PATCH', url: '/api/sessions/tax-report', payload: { name: 'taxes' } })
    expect(renamed.json()).toMatchObject({ id, name: 'vps-taxes' })

    expect((await post('/api/sessions/taxes/archive')).json()).toMatchObject({ id, status: 'succeeded' })
    expect((await post('/api/sessions/taxes/reopen')).json()).toMatchObject({ id, name: 'vps-taxes' })
    // The reopen finishes in the background; let it, so it isn't still writing the record we delete.
    await vi.waitFor(async () => expect((await app.inject('/api/sessions/taxes')).json().status).toBe('idle'))
    expect((await app.inject({ method: 'DELETE', url: '/api/sessions/taxes' })).json()).toMatchObject({ id, status: 'killed' })
    expect((await app.inject({ method: 'DELETE', url: '/api/sessions/taxes/record' })).statusCode).toBe(200)
    const gone = await app.inject('/api/sessions/taxes')
    expect(gone.statusCode).toBe(404)
    expect(gone.json().error).toContain('was deleted')
  })

  it('as the parent of a spawn', async () => {
    const parent = (await spawn({ name: 'lead' })).json()
    expect((await spawn({ parentSessionId: 'lead' })).json().parentSessionId).toBe(parent.id)
    expect((await spawn({ parentSessionId: 'nobody' })).statusCode).toBe(404)
  })
})

describe('refusals', () => {
  it('409 for Remote Control on an instance that has it turned off', async () => {
    const { id } = (await spawn({ name: 'report' })).json()
    await idle(id)
    const patch = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: '/api/sessions/report', payload })
    expect((await patch({ remoteControl: true })).statusCode).toBe(409)
    expect((await post('/api/sessions/report/connect')).statusCode).toBe(409)
    expect((await spawn({ name: 'other', remoteControl: true })).statusCode).toBe(409)
    expect((await patch({ remoteControl: true, keepAwake: true })).statusCode).toBe(400)
    expect((await app.inject('/api/sessions/report/remote')).json()).toEqual({ remoteControl: false, state: 'off', remoteSessionId: null })
  })

  it('409 with the owner when the name is spent', async () => {
    const first = (await spawn({ name: 'report' })).json()
    const res = await spawn({ name: 'Report' })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ ownerId: first.id })
    expect(adapter.spawn).toHaveBeenCalledTimes(1)
  })

  it('400 for a name that breaks the rules', async () => {
    expect((await spawn({ name: 'a/b' })).statusCode).toBe(400)
    expect(adapter.spawn).not.toHaveBeenCalled()
  })

  it('409 for a rename before the session has started, but not in the middle of a turn', async () => {
    let ready!: () => void
    adapter.waitTuiReady = vi.fn(() => new Promise<void>((r) => { ready = r }))
    const { id } = (await spawn()).json()
    const rename = () => app.inject({ method: 'PATCH', url: `/api/sessions/${id}`, payload: { name: 'report' } })
    const early = await rename()
    expect(early.statusCode).toBe(409)
    expect(early.json().error).toContain('still starting')
    await vi.waitFor(() => expect(adapter.waitTuiReady).toHaveBeenCalled())
    ready()
    await vi.waitFor(async () => expect((await app.inject(`/api/sessions/${id}`)).json().status).toBe('running'))
    expect((await rename()).json()).toMatchObject({ name: 'vps-report', status: 'running' })
  })

  it('400 for a rename bundled with other edits, applying neither', async () => {
    const { id } = (await spawn()).json()
    await idle(id)
    const res = await app.inject({ method: 'PATCH', url: `/api/sessions/${id}`, payload: { name: 'report', keepAwake: true } })
    expect(res.statusCode).toBe(400)
    expect((await app.inject(`/api/sessions/${id}`)).json()).toMatchObject({ keepAwake: false })
  })

  it('refuses a taken name on import before writing the transcript', async () => {
    await spawn({ name: 'report' })
    const boundary = '----names'
    const part = (n: string, v: string, extra = '') => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"${extra}\r\n\r\n${v}\r\n`
    const uuid = '12345678-0000-4000-8000-00000000abcd'
    const res = await app.inject({
      method: 'POST', url: '/api/sessions/import',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: part('projectId', projectId) + part('name', 'report')
        + part('file', JSON.stringify({ sessionId: uuid }), '; filename="s.jsonl"') + `--${boundary}--\r\n`,
    })
    expect(res.statusCode).toBe(409)
  })
})
