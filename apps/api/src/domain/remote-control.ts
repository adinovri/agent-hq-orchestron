import path from 'node:path'
import { writeJson } from '@agent-hq-orchestron/file-store'
import type { LaunchRemote, SessionMetadata } from '@agent-hq-orchestron/shared'

/** Remote Control was asked for where it cannot be had. */
export class RemoteControlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RemoteControlError'
  }
}

/** What a session's hooks report: a prompt came in, a turn was cut short. */
export type RemoteEvent = 'prompt' | 'end'

export interface RemoteControlConfig {
  /** This API, as reachable from the machine it runs on. */
  apiUrl: string
  token?: string
  /** Absolute path of dist/remote-hook.js. */
  hookScriptPath: string
}

/**
 * The part of a Claude launch that differs with Remote Control.
 *
 * Everything here goes through `--settings`, so it reaches this one session
 * and leaves the user's own Claude settings alone.
 */
export class RemoteControlLauncher {
  constructor(private readonly dataDir: string, private readonly config: RemoteControlConfig) {}

  settingsPath(sessionId: string): string {
    return path.join(this.dataDir, 'remote-control', `${sessionId}.settings.json`)
  }

  hookConfigPath(sessionId: string): string {
    return path.join(this.dataDir, 'remote-control', `${sessionId}.hook.json`)
  }

  files(sessionId: string): string[] {
    return [this.settingsPath(sessionId), this.hookConfigPath(sessionId)]
  }

  /** Rewritten at every launch, so a rotated token or moved port is picked up. */
  async on(sessionId: string): Promise<LaunchRemote> {
    // In a file of its own, not in the hook's arguments, which `ps` shows.
    await writeJson(this.hookConfigPath(sessionId), {
      apiUrl: this.config.apiUrl, token: this.config.token, sessionId,
    })
    await writeJson(this.settingsPath(sessionId), {
      // Orchestron runs Claude with permission prompts off, and by default
      // Claude Code holds messages from other sessions for such a session.
      crossSessionInbound: 'accept',
      hooks: {
        UserPromptSubmit: this.report(sessionId, 'prompt'),
        // The two ways a turn ends without the transcript saying so.
        Interrupt: this.report(sessionId, 'end'),
        StopFailure: this.report(sessionId, 'end'),
      },
    })
    return { mode: 'on', settingsPath: this.settingsPath(sessionId) }
  }

  private report(sessionId: string, event: RemoteEvent) {
    return [{
      hooks: [{
        type: 'command',
        command: process.execPath,
        args: [this.config.hookScriptPath, this.hookConfigPath(sessionId), event],
        async: true,
        timeout: 10,
      }],
    }]
  }
}

/**
 * What a session record asks for at launch.
 *
 * `off` is not the same as nothing: `claude --resume` reconnects a
 * conversation that had Remote Control before, so one that had it must be told
 * not to. A session that never had it is launched exactly as it always was.
 */
export function wantedRemote(session: Pick<SessionMetadata, 'remoteControl'>, enabled: boolean): 'on' | 'off' | undefined {
  if (session.remoteControl === undefined) return undefined
  return session.remoteControl === true && enabled ? 'on' : 'off'
}
