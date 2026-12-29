import { execFile as execFileCb } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)

export interface Proc { pid: number; ppid: number; pgid: number; name: string }

/** Every process on the machine. The `=` drops the header on Linux and macOS
 *  alike, and macOS gives the full path where Linux gives the name. */
export async function listProcesses(): Promise<Proc[]> {
  const { stdout } = await execFile('ps', ['-eo', 'pid=,ppid=,pgid=,comm='], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })
  return parseProcesses(stdout)
}

export function parseProcesses(stdout: string): Proc[] {
  return stdout.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), name: path.basename(m[4]!) }] : []
  })
}

/**
 * What Claude started besides itself and still runs in the pane: background
 * commands, and for a moment hooks and the status line.
 *
 * Claude gives each command a process group of its own and keeps its MCP
 * servers in the one it runs in. So this needs no list of names, which could
 * never hold every server, and leaves out what a server starts in turn, such
 * as a browser.
 */
export function claudeCommands(procs: Proc[], panePid: number): Proc[] {
  const pane = procs.find((p) => p.pid === panePid)
  if (!pane) return []
  const childrenOf = childMap(procs)
  // `claude` may be a launcher that runs the real one as its child.
  const claudes = [pane]
  for (const c of claudes) claudes.push(...(childrenOf.get(c.pid) ?? []).filter((p) => p.pgid === pane.pgid && p.name === 'claude'))
  return claudes.flatMap((c) => (childrenOf.get(c.pid) ?? []).filter((p) => p.pgid !== pane.pgid))
}

const COMPANIONS = new Set([
  'bash', 'zsh', 'sh', 'fish', 'tmux', 'claude', 'node',
  'vim', 'vi', 'less', 'tail', 'man', 'nano',
])

/** The same for an agent whose process groups we know nothing about: anything
 *  under the pane that doesn't go by the name of a shell, a pager, a Node
 *  thread or an MCP server. */
export function unknownDescendants(procs: Proc[], panePid: number): Proc[] {
  const childrenOf = childMap(procs)
  const found = [...(childrenOf.get(panePid) ?? [])]
  for (const p of found) found.push(...(childrenOf.get(p.pid) ?? []))
  return found.filter(({ name }) => !COMPANIONS.has(name) && !name.includes('mcp') && !name.startsWith('node-'))
}

function childMap(procs: Proc[]): Map<number, Proc[]> {
  const map = new Map<number, Proc[]>()
  for (const p of procs) {
    if (p.pid === p.ppid) continue
    const siblings = map.get(p.ppid)
    if (siblings) siblings.push(p)
    else map.set(p.ppid, [p])
  }
  return map
}
