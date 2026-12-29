import type { RemoteState, SessionMetadata } from '@agent-hq-orchestron/shared'

/** What the Remote Control button needs to know about a session. */
export type RemoteSession = Pick<
  SessionMetadata, 'agentType' | 'name' | 'status' | 'useTmux' | 'metadata' | 'remoteControl'
>

export type RemoteSwitch =
  | { show: false }
  /** `blocked`: why it can't be switched on. Switching off is never blocked. */
  | { show: true; on: boolean; blocked: string | null }

/**
 * Whether to offer the switch on a session, and what is in the way.
 *
 * The API decides; this only keeps the page from offering what it would
 * refuse. `enabled` is the server's `enableRemoteControl`.
 */
export function remoteSwitch(session: RemoteSession, enabled: boolean): RemoteSwitch {
  if (!enabled || session.agentType !== 'claude') return { show: false }
  // Same rule as the keep-awake button beside it: nothing to switch on a
  // session that has ended.
  if (['succeeded', 'failed', 'killed'].includes(session.status)) return { show: false }
  if (!(session.useTmux ?? true) || session.metadata?.forkedFrom) return { show: false }
  return {
    show: true,
    on: session.remoteControl === true,
    blocked: session.name
      ? null
      : 'Remote Control needs a session name. Give it one with: orchestron session rename <id> <name>',
  }
}

export function remoteButtonTitle(s: Extract<RemoteSwitch, { show: true }>): string {
  if (s.on) return 'Remote Control ON — click to disable (prompts then come from Orchestron only)'
  return s.blocked ??
    'Remote Control OFF — click to let claude.ai, the Claude app and your other Claude sessions prompt this one'
}

const STATE_TEXT: Record<RemoteState, { label: string; title: string } | null> = {
  off: null,
  'not-running': { label: 'remote: on open', title: 'Remote Control is on and connects when this session is opened' },
  pending: { label: 'remote: pending', title: 'The switch takes effect once the current turn and any background commands have finished' },
  starting: { label: 'remote: starting', title: 'Claude is starting with Remote Control' },
  connecting: { label: 'remote: connecting', title: 'Connecting to claude.ai' },
  connected: { label: 'remote', title: 'Connected: claude.ai, the Claude app and your other Claude sessions can prompt this session' },
  failed: { label: 'remote: failed', title: 'Claude could not connect to claude.ai. Attach to the session and run /remote-control to see why' },
  unknown: { label: 'remote', title: 'Remote Control is on. Claude does not show whether it is connected' },
}

/** Chip for the detail page. `state` is undefined until the first answer. */
export function remoteChip(state: RemoteState | undefined): { label: string; title: string } | null {
  return state === undefined ? null : STATE_TEXT[state]
}
