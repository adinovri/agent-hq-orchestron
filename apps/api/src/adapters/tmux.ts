import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)

export async function newSession(
  name: string, argv: string[], cwd: string, env?: NodeJS.ProcessEnv, size?: { cols: number; rows: number },
): Promise<void> {
  const envFlags: string[] = []
  if (env) {
    for (const [key, val] of Object.entries(env)) {
      if (val !== undefined && key !== 'PATH' && !key.startsWith('_')) {
        envFlags.push('-e', `${key}=${val}`)
      }
    }
  }

  const tmuxArgs = ['new-session', '-d', '-s', name, ...(size ? ['-x', String(size.cols), '-y', String(size.rows)] : []), ...envFlags, '-c', cwd, ...argv]

  // When invoked from inside a systemd service scope, tmux's transient-scope creation
  // for pane cgroups is denied and the session dies within seconds. Wrap with
  // `systemd-run --user --scope` so tmux client runs in a fresh scope and its
  // spawned pane can create its own scope successfully.
  //
  // If systemd-run isn't available, fall back to plain tmux.
  try {
    await execFile('systemd-run', ['--user', '--scope', '--collect', 'tmux', ...tmuxArgs])
  } catch (err) {
    const msg = (err as Error).message ?? ''
    if (msg.includes('ENOENT') || msg.includes('command not found')) {
      await execFile('tmux', tmuxArgs)
    } else {
      throw err
    }
  }
}

export async function sendKeys(sessionName: string, keys: string): Promise<void> {
  await execFile('tmux', ['send-keys', '-t', sessionName, keys, ''])
}

/** Send a sequence of named keys (Down, Up, Enter, Escape, y, n, …) in one
 *  `tmux send-keys` invocation. Each item becomes a separate argument so
 *  tmux interprets it as a distinct key. */
export async function sendKeySequence(sessionName: string, keys: string[]): Promise<void> {
  if (keys.length === 0) return
  await execFile('tmux', ['send-keys', '-t', sessionName, ...keys])
}

export async function capturePane(sessionName: string): Promise<string> {
  const { stdout } = await execFile('tmux', [
    'capture-pane', '-p', '-t', sessionName,
  ])
  return stdout
}

export async function setBuffer(sessionName: string, text: string): Promise<void> {
  await execFile('tmux', ['set-buffer', '-t', sessionName, text])
}

export async function pasteBuffer(sessionName: string): Promise<void> {
  await execFile('tmux', ['paste-buffer', '-t', sessionName])
}

/** Paste through a buffer of the session's own, bracketed where the program
 *  asks for it. The unnamed buffer `setBuffer` fills is shared by the whole
 *  tmux server, so another session's prompt can land in it before the paste. */
export async function pasteText(sessionName: string, text: string): Promise<void> {
  await execFile('tmux', ['set-buffer', '-b', `type-${sessionName}`, text])
  await execFile('tmux', ['paste-buffer', '-d', '-p', '-b', `type-${sessionName}`, '-t', sessionName])
}

/** Claude takes a longer burst of input for a paste. */
const TYPE_CHUNK = 500

/** Type text, line breaks included, without submitting it. `paste-buffer`
 *  sends a line feed as Enter unless told not to (`-r`); as it is, it starts a
 *  new line. Not a bracketed paste: Claude would show the model anything over a
 *  few lines as text pasted in from elsewhere. A tab would pick from an open
 *  menu, so it goes in as the four spaces Claude makes of a pasted one. */
export async function typeText(sessionName: string, text: string): Promise<void> {
  const chars = Array.from(text.replace(/\r\n?/g, '\n').replace(/\t/g, '    '))
  const buffer = `type-${sessionName}`
  for (let i = 0; i < chars.length; i += TYPE_CHUNK) {
    await execFile('tmux', ['set-buffer', '-b', buffer, '--', chars.slice(i, i + TYPE_CHUNK).join('')])
    await execFile('tmux', ['paste-buffer', '-d', '-r', '-b', buffer, '-t', sessionName])
  }
}

export async function backspace(sessionName: string, count: number): Promise<void> {
  await execFile('tmux', ['send-keys', '-t', sessionName, '-N', String(count), 'BSpace'])
}

export async function killSession(sessionName: string): Promise<void> {
  try {
    await execFile('tmux', ['kill-session', '-t', sessionName])
  } catch {
    // session may already be gone
  }
}
