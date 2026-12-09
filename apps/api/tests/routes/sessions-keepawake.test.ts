import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Fastify from 'fastify'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sessionsPlugin } from '../../src/routes/sessions.js'
import { SessionManager } from '../../src/domain/session-manager.js'
import { AdapterRegistry } from '../../src/adapters/registry.js'
import { ProjectRegistry } from '../../src/domain/project-registry.js'
import { DelegationTracker } from '../../src/domain/delegation-tracker.js'
import { HookRunner } from '../../src/domain/hook-runner.js'
import { TemplateResolver } from '../../src/domain/template-resolver.js'
import type { AgentAdapter } from '@agent-hq-orchestron/shared'

let tmpDir: string
let app: ReturnType<typeof Fastify>
let registry: ProjectRegistry
let manager: SessionManager

function makeAdapter(): AgentAdapter {
  return {
    name: 'mock',
    spawn: vi.fn().mockResolvedValue({
      tmuxName: 'mock-session',
      claudeUuid: '00000000-0000-0000-0000-000000000001',
      jsonlPath: '/tmp/mock.jsonl',
    }),
    resume: vi.fn(),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    waitTuiReady: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
  }
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-keepawake-test-'))
  const adapterRegistry = new AdapterRegistry()
  adapterRegistry.register('claude', makeAdapter())
  manager = new SessionManager({ dataDir: tmpDir, maxConcurrent: 10 }, adapterRegistry)
  registry = new ProjectRegistry(tmpDir)

  app = Fastify({ logger: false })
  await app.register(sessionsPlugin(
    manager,
    new HookRunner({ dataDir: tmpDir }),
    new TemplateResolver(tmpDir),
    new DelegationTracker(tmpDir),
    registry,
  ))
  await app.ready()
})

afterEach(async () => {
  await app.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function makeProject() {
  const p = await registry.create({ name: 'Test', path: os.tmpdir(), agentType: 'claude' })
  return p.id
}

describe('POST /api/sessions — keepAwake field', () => {
  it('defaults keepAwake to false when omitted', async () => {
    const projectId = await makeProject()
    const res = await app.inject({
      method: 'POST', url: '/api/sessions',
      payload: { projectId, prompt: 'hi' },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().keepAwake).toBe(false)
  })

  it('persists keepAwake=true from spawn body', async () => {
    const projectId = await makeProject()
    const res = await app.inject({
      method: 'POST', url: '/api/sessions',
      payload: { projectId, prompt: 'hi', keepAwake: true },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().keepAwake).toBe(true)
  })

  it('persists keepAwake=false explicitly', async () => {
    const projectId = await makeProject()
    const res = await app.inject({
      method: 'POST', url: '/api/sessions',
      payload: { projectId, prompt: 'hi', keepAwake: false },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().keepAwake).toBe(false)
  })

  it('persists keepAwake to the JSON file on disk', async () => {
    const projectId = await makeProject()
    const res = await app.inject({
      method: 'POST', url: '/api/sessions',
      payload: { projectId, prompt: 'hi', keepAwake: true },
    })
    const { id } = res.json()
    const rec = JSON.parse(fs.readFileSync(path.join(tmpDir, 'sessions', `${id}.json`), 'utf8'))
    expect(rec.keepAwake).toBe(true)
  })
})

describe('PATCH /api/sessions/:uuid — keepAwake toggle any state', () => {
  it('can toggle keepAwake on a spawning session (no state restriction)', async () => {
    const projectId = await makeProject()
    const created = (await app.inject({
      method: 'POST', url: '/api/sessions', payload: { projectId, prompt: 'hi' },
    })).json()
    const res = await app.inject({
      method: 'PATCH', url: `/api/sessions/${created.id}`,
      payload: { keepAwake: true },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().keepAwake).toBe(true)
  })
})

describe('POST /api/sessions — keepAwake via multipart', () => {
  it('parses keepAwake=true from FormData string field', async () => {
    const projectId = await makeProject()
    const boundary = '----WebKitFormBoundary1234'
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="projectId"',
      '',
      projectId,
      `--${boundary}`,
      'Content-Disposition: form-data; name="prompt"',
      '',
      'hello',
      `--${boundary}`,
      'Content-Disposition: form-data; name="keepAwake"',
      '',
      'true',
      `--${boundary}--`,
    ].join('\r\n')

    const res = await app.inject({
      method: 'POST', url: '/api/sessions',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().keepAwake).toBe(true)
  })
})
