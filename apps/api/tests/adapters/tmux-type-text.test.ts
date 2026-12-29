import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { typeText } from '../../src/adapters/tmux.js'

const hasTmux = spawnSync('tmux', ['-V']).status === 0

// Against a real tmux: what matters is which bytes reach the program.
describe.skipIf(!hasTmux)('typeText', () => {
  let dir: string
  let received: string
  const before = { tmpdir: process.env['TMUX_TMPDIR'], tmux: process.env['TMUX'] }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'type-'))
    received = path.join(dir, 'received')
    process.env['TMUX_TMPDIR'] = dir
    delete process.env['TMUX']
    execFileSync('tmux', ['new-session', '-d', '-s', 'pane', `stty raw -echo; touch '${received}'; exec cat >> '${received}'`])
    await vi.waitFor(() => expect(fs.existsSync(received)).toBe(true))
  })
  afterAll(() => {
    execFileSync('tmux', ['kill-server'])
    if (before.tmpdir === undefined) delete process.env['TMUX_TMPDIR']
    else process.env['TMUX_TMPDIR'] = before.tmpdir
    if (before.tmux !== undefined) process.env['TMUX'] = before.tmux
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function typed(text: string, expected: string) {
    fs.truncateSync(received)
    await typeText('pane', text)
    await vi.waitFor(() => expect(fs.readFileSync(received, 'utf8')).toBe(expected))
  }

  it('keeps line breaks and blank lines, and never presses Enter', async () => {
    await typed('first\n\nthird\n  indented', 'first\n\nthird\n  indented')
    await typed('from\r\nWindows\rand old Macs', 'from\nWindows\nand old Macs')
  })

  it('takes a list, which starts with a dash', () => typed('- a\n- b', '- a\n- b'))

  it('turns tabs into spaces', () => typed('if x:\n\ty', 'if x:\n    y'))

  it('gets a long prompt across whole', async () => {
    const long = Array.from({ length: 900 }, (_, n) => `line ${n} é 👍`).join('\n')
    await typed(long, long)
  })
})
