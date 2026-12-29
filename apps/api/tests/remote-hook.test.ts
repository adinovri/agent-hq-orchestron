import { describe, it, expect } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { AddressInfo } from 'node:net'

const script = path.resolve(import.meta.dirname, '../src/remote-hook.ts')
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

function run(config: string, env: Record<string, string> = {}, event = 'prompt'): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', tsx, script, config, event], { env: { PATH: process.env['PATH'], ...env } })
    let output = ''
    child.stdout.on('data', (d) => { output += d })
    child.stderr.on('data', (d) => { output += d })
    child.on('close', (code) => resolve({ code, output }))
  })
}

describe('remote-hook', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-')), 'c.json')

  it('reports the prompt with the remote session id', async () => {
    const seen: Array<{ url?: string; auth?: string; body: unknown }> = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => { seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) }); res.end('{}') })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    fs.writeFileSync(file, JSON.stringify({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'tok', sessionId: 's1' }))
    const { code } = await run(file, { CLAUDE_CODE_BRIDGE_SESSION_ID: 'session_abc' })
    server.close()
    expect(code).toBe(0)
    expect(seen).toEqual([{ url: '/api/sessions/s1/remote-event', auth: 'Bearer tok', body: { event: 'prompt', remoteSessionId: 'session_abc' } }])
  })

  it('names the file to watch at the start of a session, without the API', async () => {
    fs.writeFileSync(file, JSON.stringify({ apiUrl: 'http://127.0.0.1:1', sessionId: 's1', askPath: '/data/s1.ask' }))
    const { output } = await run(file, {}, 'watch')
    expect(JSON.parse(output)).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', watchPaths: ['/data/s1.ask'] } })
  })

  it('stays silent when the API is down', async () => {
    fs.writeFileSync(file, JSON.stringify({ apiUrl: 'http://127.0.0.1:1', sessionId: 's1' }))
    expect(await run(file)).toEqual({ code: 0, output: '' })
  })
})
