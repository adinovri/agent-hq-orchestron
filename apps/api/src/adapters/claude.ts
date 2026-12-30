/**
 * Claude CLI adapter — interactive tmux (default) and headless.
 *
 * TMUX MODE (`useTmux !== false`): the original path. Interactive TUI in a
 * tmux window. CONSTRAINT: this path must NEVER use `claude -p` / `--print`
 * — buildArgv still asserts that.
 *
 * HEADLESS MODE (`useTmux === false`): one-shot `claude -p` child process.
 * The prompt goes in argv, the process runs the whole turn and exits.
 *
 * Transcript ownership: Claude CLI always writes its own JSONL to
 * `<CLAUDE_CONFIG_DIR>/projects/<mangled-cwd>/<session-uuid>.jsonl` in `-p`
 * mode exactly as it does interactively (verified on 2.1.266). That file is
 * the single source of truth — orchestron does NOT tee stdout into a second
 * transcript. stdout is still drained (an unread pipe would fill and wedge
 * the child) and the terminal `{"type":"result"}` event is picked out of it
 * for the final response, token usage and cost.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'
import type {
  AgentAdapter, SpawnConfig, ResumeConfig, TmuxHandle, HeadlessResult, TokenUsage, LaunchRemote,
} from '@agent-hq-orchestron/shared'
import {
  resolveUseTmux,
  ORCHESTRON_RESULT_SCHEMA_JSON,
  STRUCTURED_OUTPUT_ENFORCE_PREFIX,
} from '@agent-hq-orchestron/shared'
import * as tmux from './tmux.js'

const FORBIDDEN_FLAGS = new Set(['-p', '--print'])
// Real prompt marker (post-interstitials): status bar with model/version, the
// shortcuts hint, or the permission-mode indicator. The third alternative is
// what a `tui: fullscreen` config dir leaves us: fullscreen renders a permanent
// mode status bar (`⏵⏵ auto mode on (shift+tab to cycle) · ← for agents`) and
// no version line at all, so the first two never match and a perfectly ready
// TUI spun to the deadline.
const TUI_READY_RE = /v[0-9]+\.[0-9]+\.[0-9]+ │|\?\s+for shortcuts|\(shift\+tab to cycle\)/
// Trust folder interstitial (default cursor on "No, exit" — need Down + Enter to accept)
const TRUST_PROMPT_RE = /Is this a project you|Yes, I trust this folder/
// Numbered menu interstitial (theme picker etc — Enter accepts default)
const MENU_INTERSTITIAL_RE = /❯\s*[0-9]+\./
// Dismissable interstitials (checkboxes, wizards, "Teach auto mode?" etc) —
// Any pane that offers "Esc to cancel" is a modal we can Esc out of safely.
const ESC_DISMISS_RE = /Esc to cancel|esc to (cancel|dismiss|close)/

/**
 * Whether the pane shows the line prompts are typed on: `❯` between two rules.
 * Every dialog takes its place, and it is there while Claude works. The lines
 * around it can't tell as much: a pane cuts off the end of what doesn't fit,
 * be it a dialog's own hint or the mode bar.
 */
function inputLineShown(pane: string): boolean {
  const lines = pane.split('\n').map((l) => l.trimEnd()).filter(Boolean)
  const rules = lines.flatMap((l, i) => (/^─{10}/.test(l) ? [i] : []))
  if (rules.length >= 2 && /^[❯!]/.test(lines[rules.at(-2)! + 1]!)) return true
  return TUI_READY_RE.test(lines.slice(-3).join('\n'))
}


const squash = (s: string): string => s.replace(/\s+/g, '')

/** What is on the input line, without whitespace since the pane wraps and
 *  indents. When there is more than fits, the rule above it says so, and a low
 *  pane cuts off the one below. */
function inputText(pane: string): string | null {
  const lines = pane.split('\n')
  const rules = lines.flatMap((l, i) => (/^─{3}/.test(l) ? [i] : []))
  if (/^─+ ↑/.test(lines[rules.at(-1) ?? 0]!)) rules.push(lines.length)
  const [top, bottom] = rules.slice(-2)
  return top === undefined || bottom === undefined ? null : squash(lines.slice(top + 1, bottom).join('')).replace(/^❯/, '')
}

/** The prompts in the conversation on screen: a line that starts with `❯`, and
 *  the indented ones below it. */
function shownPrompts(pane: string): string[] {
  const input = pane.search(/^─{3}.*\n[❯!]/m)
  return (input < 0 ? pane : pane.slice(0, input)).match(/^❯.*(?:\n(?: .*)?$)*/gm)?.map((p) => p.slice(1)) ?? []
}

/** How the input line shows part of a long prompt. */
const FOLDED_RE = /\[Pastedtext#\d+(?:\+\d+lines)?\]/g

/** Whether that is (the visible part of) a prompt. */
function isFrom(prompt: string, input: string): boolean {
  const whole = squash(prompt)
  return input.split(FOLDED_RE).every((part) => whole.includes(part))
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Claude Code's one-time question before Remote Control is used on a machine.
 *  Both options have to be there as options: the words alone may just as well
 *  be part of a conversation on screen. */
const REMOTE_APPROVAL_RES = [/^\s*(❯\s*)?(\d+\.\s*)?Enable Remote Control\s*$/m, /^\s*(❯\s*)?(\d+\.\s*)?Never mind\s*$/m]

/** Ends the tmux name of a session launched with Remote Control on. The name
 *  is on the session record, so what a process was launched with stays known
 *  across API restarts and through every launch path. */
const REMOTE_SUFFIX = '-rc'

/** Claude drops the Remote Control indicator from its footer when the window
 *  is too narrow for it, and tmux's default of 80 columns is. */
const REMOTE_WINDOW = { cols: 160, rows: 50 }

/** The lines under the input box. */
function footerOf(pane: string): string {
  const lines = pane.split('\n')
  const box = lines.map((l) => /^\s*─{10,}/.test(l)).lastIndexOf(true)
  return box === -1 ? '' : lines.slice(box + 1).join('\n')
}

/**
 * Compute the actual JSONL transcript path Claude CLI writes to.
 *
 * Claude convention: `<CLAUDE_CONFIG_DIR>/projects/<mangled-cwd>/<session-uuid>.jsonl`
 * Where <mangled-cwd> replaces "/" with "-", keeping leading "-".
 *
 * Example: cwd=/home/you, configDir=/home/you/ClaudeConfigs/work
 * → /home/you/ClaudeConfigs/work/projects/-home-you/<uuid>.jsonl
 */
function expandHome(p: string): string {
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  if (p === '~') return os.homedir()
  return p
}

/** Effective Claude config dir — falls back to the CLAUDE_CONFIG_DIR env
 *  var before defaulting to ~/.claude, matching Claude CLI's own resolution.
 *  Exported so session-manager can persist it in SessionMetadata at spawn
 *  time and reuse the same value for wake-up / reopen / clone. */
export function effectiveClaudeConfigDir(explicit?: string): string {
  return expandHome(explicit ?? process.env['CLAUDE_CONFIG_DIR'] ?? path.join(os.homedir(), '.claude'))
}

/** Claude's per-workspace directory name: the absolute cwd with every "/"
 *  and every "." replaced by "-" (leading dash kept, so a hidden folder like
 *  `/home/x/.foo/bar` becomes `-home-x--foo-bar` — two consecutive dashes
 *  where the `/.` was). Persisted on the session record as `cwdSlug` so the
 *  transcript path can be rebuilt later without needing the project record —
 *  the project may have been edited or deleted by then. */
export function mangleCwd(workspace: string): string {
  return expandHome(workspace).replace(/[/.]/g, '-')
}

export function claudeTranscriptPath(workspace: string, configDir: string | undefined, uuid: string): string {
  const baseDir = effectiveClaudeConfigDir(configDir)
  return path.join(baseDir, 'projects', mangleCwd(workspace), `${uuid}.jsonl`)
}

/** Rebuild a transcript path from the tuple persisted on a session record.
 *  Mirrors `claudeTranscriptPath` but takes the already-mangled slug, so it
 *  works for sessions whose workspace has since moved. */
export function claudeTranscriptPathFromSlug(configDir: string | undefined, cwdSlug: string, uuid: string): string {
  return path.join(effectiveClaudeConfigDir(configDir), 'projects', cwdSlug, `${uuid}.jsonl`)
}

/**
 * Best available transcript path for a Claude session record.
 *
 * `jsonlPath` recorded at spawn is authoritative and normally correct — this
 * only matters when it is empty (a spawn that died before the adapter filled
 * it in) or points somewhere the file no longer is. In those cases the
 * `configDir` + `cwdSlug` + `claudeSessionUuid` tuple on the record rebuilds
 * it without consulting the project, which may since have been edited or
 * deleted.
 *
 * Returns the recorded path unchanged when nothing better can be derived, so
 * callers get a consistent "the path we believe in" either way.
 */
export function resolveClaudeTranscriptPath(session: {
  jsonlPath?: string
  configDir?: string
  cwdSlug?: string
  claudeSessionUuid?: string
}, fileExists: (p: string) => boolean): string {
  if (session.jsonlPath && fileExists(session.jsonlPath)) return session.jsonlPath
  if (session.cwdSlug && session.claudeSessionUuid) {
    const rebuilt = claudeTranscriptPathFromSlug(session.configDir, session.cwdSlug, session.claudeSessionUuid)
    if (fileExists(rebuilt)) return rebuilt
  }
  return session.jsonlPath ?? ''
}

function buildArgv(opts: {
  model?: string
  effort?: string
  name?: string
  configDir?: string
  mcpConfigPath?: string
  remote?: LaunchRemote
  sessionMode: { type: 'new'; uuid: string } | { type: 'resume'; uuid: string }
}): string[] {
  const argv: string[] = ['claude']

  if (opts.configDir) {
    // passed via env CLAUDE_CONFIG_DIR, not argv — but still verify no forbidden flags
  }

  if (opts.model) argv.push('--model', opts.model)
  if (opts.effort) argv.push('--effort', opts.effort)
  if (opts.name) argv.push('--name', opts.name)
  if (opts.remote?.mode === 'on') {
    // `--remote-control` takes an optional value and would swallow whatever
    // follows it, so the name is always spelled out.
    if (!opts.name) throw new Error('Remote Control needs a session name')
    argv.push('--remote-control', opts.name, '--settings', opts.remote.settingsPath)
  } else if (opts.remote?.mode === 'off') {
    argv.push('--settings', JSON.stringify({ disableRemoteControl: true }))
  }
  if (opts.mcpConfigPath) argv.push('--mcp-config', opts.mcpConfigPath)
  argv.push('--permission-mode', 'bypassPermissions')

  // Auto-allow the 10 orchestron MCP tools so an agent under a managed
  // policy that overrides bypassPermissions (an enterprise plan setting
  // `disableBypassPermissionsMode: "disable"`) doesn't freeze on every
  // spawn_session / note_set call waiting for approval. These tools all
  // route through the orchestron API which enforces its own guardrails
  // (rate limits, max children, depth, per-parent mutex) so first-party
  // orchestron trust is warranted; user-defined MCP servers stay gated.
  argv.push('--allowedTools', MCP_TOOLS_TMUX.join(','))

  if (opts.sessionMode.type === 'new') {
    argv.push('--session-id', opts.sessionMode.uuid)
  } else {
    argv.push('--resume', opts.sessionMode.uuid)
  }

  for (const flag of argv) {
    if (FORBIDDEN_FLAGS.has(flag)) {
      throw new Error(`Forbidden flag in argv: ${flag}. Claude adapter must not use -p/--print.`)
    }
  }

  return argv
}

/** Orchestron MCP tools auto-allowed for interactive sessions. */
const MCP_TOOLS_TMUX = [
  'mcp__orchestron__spawn_session',
  'mcp__orchestron__wait_for_idle',
  'mcp__orchestron__send_input',
  'mcp__orchestron__get_status',
  'mcp__orchestron__read_transcript',
  'mcp__orchestron__list_projects',
  'mcp__orchestron__list_sessions',
  'mcp__orchestron__note_get',
  'mcp__orchestron__note_set',
  'mcp__orchestron__note_list',
]

/** Same list minus `wait_for_idle`. That tool blocks until a CHILD session
 *  goes idle, which can be minutes. A headless session is multi-turn now,
 *  but each of its turns is still a single process with no way to interrupt
 *  it — so the parent's turn would sit blocked for the whole wait, burning
 *  its context window on a poll loop. Async delegation (Phase 3) replaces
 *  it with a callback that resumes the parent when the child lands. */
const MCP_TOOLS_HEADLESS = MCP_TOOLS_TMUX.filter((t) => t !== 'mcp__orchestron__wait_for_idle')

/** Keep at most this many bytes of the child's stderr for `failureReason`.
 *  Enough for a stack trace or auth error, small enough to store on the
 *  session record. */
const STDERR_TAIL_BYTES = 8 * 1024

/** Build argv for a headless (`claude -p`) invocation. Unlike buildArgv the
 *  prompt travels in argv rather than through a tmux paste. */
export function buildHeadlessArgv(opts: {
  prompt: string
  model?: string
  effort?: string
  name?: string
  mcpConfigPath?: string
  /** Opt into the structured-output contract for this run. Claude's
   *  `--json-schema` takes the schema INLINE as a JSON string and errors on
   *  a path (`--json-schema is not valid JSON`), so the shared schema object
   *  is serialised here rather than read from `outputSchemaPath` — that
   *  field exists for Codex, whose flag does take a file. */
  structuredOutput?: boolean
  sessionMode: { type: 'new'; uuid: string } | { type: 'resume'; uuid: string }
}): string[] {
  // `--verbose` is required for `--output-format stream-json` under `-p`.
  const argv: string[] = ['claude', '-p', '--output-format', 'stream-json', '--verbose']

  if (opts.model) argv.push('--model', opts.model)
  if (opts.effort) argv.push('--effort', opts.effort)
  if (opts.name) argv.push('--name', opts.name)
  if (opts.mcpConfigPath) argv.push('--mcp-config', opts.mcpConfigPath)
  if (opts.structuredOutput) argv.push('--json-schema', ORCHESTRON_RESULT_SCHEMA_JSON)
  argv.push('--permission-mode', 'bypassPermissions')
  argv.push('--allowedTools', MCP_TOOLS_HEADLESS.join(','))

  if (opts.sessionMode.type === 'new') {
    // Pre-assign the id so the transcript path is known before the process
    // has written anything — no post-hoc directory scan needed.
    argv.push('--session-id', opts.sessionMode.uuid)
  } else {
    argv.push('--resume', opts.sessionMode.uuid)
  }

  // Prompt last, after `--`, so a prompt starting with "-" is not parsed
  // as a flag.
  argv.push('--', opts.prompt)
  return argv
}

/** CLAUDE_CONFIG_DIR override for a spawn, or undefined when the effective
 *  dir is the harness default.
 *
 *  Skip the env when it resolves to ~/.claude: Claude Code 2.x stores OAuth
 *  tokens in the macOS Keychain under a service name that HASHES the
 *  CLAUDE_CONFIG_DIR value, so `claude` bare (env unset) reads
 *  `Claude Code-credentials` while `CLAUDE_CONFIG_DIR=~/.claude claude`
 *  reads `Claude Code-credentials-<hash>`. Setting it explicitly when the
 *  value is already the default points at a keychain entry the user's
 *  interactive shell never authenticated, and the spawned claude re-prompts
 *  for OAuth. Leaving it inherited matches the interactive shell. */
export function buildClaudeEnv(configDir: string | undefined): NodeJS.ProcessEnv | undefined {
  const defaultDir = path.join(os.homedir(), '.claude')
  const expanded = configDir ? expandHome(configDir) : undefined
  return expanded && expanded !== defaultDir ? { CLAUDE_CONFIG_DIR: expanded } : undefined
}

/** Parse one line of `--output-format stream-json` output. Only the terminal
 *  `result` event carries what we need; everything else is ignored (the
 *  native JSONL already has it). */
function parseClaudeResultLine(line: string): Partial<HeadlessResult> | null {
  let ev: {
    type?: string
    subtype?: string
    is_error?: boolean
    result?: string
    session_id?: string
    total_cost_usd?: number
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    }
  }
  try { ev = JSON.parse(line) } catch { return null }
  if (ev.type !== 'result') return null

  const out: Partial<HeadlessResult> = {}
  if (typeof ev.result === 'string') out.finalResponse = ev.result
  if (ev.session_id) out.sessionId = ev.session_id
  if (typeof ev.total_cost_usd === 'number') out.costUsd = ev.total_cost_usd
  if (ev.usage) {
    const usage: TokenUsage = {
      input: ev.usage.input_tokens ?? 0,
      output: ev.usage.output_tokens ?? 0,
    }
    if (ev.usage.cache_read_input_tokens != null) usage.cacheRead = ev.usage.cache_read_input_tokens
    if (ev.usage.cache_creation_input_tokens != null) usage.cacheCreation = ev.usage.cache_creation_input_tokens
    out.tokenUsage = usage
  }
  return out
}

/**
 * The plain text a stream-json message event puts on screen.
 *
 * `content` is an array of blocks. Only `text` blocks are the model (or the
 * harness) talking: `thinking` is not addressed to anyone, and `tool_use` /
 * `tool_result` are machinery. The native JSONL writes the same nudge with
 * `content` as a bare string, so both shapes are accepted.
 */
function messageText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type?: string; text?: string } => !!b && typeof b === 'object')
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n')
}

/**
 * One stream-json line, reduced to the only two things this adapter reads out
 * of the stream.
 *
 * The `result` event carries the turn's outcome. The `user` / `assistant` text
 * events carry the turn's *provenance* — specifically whether Claude Code had
 * to inject a `[structured-output-enforce]` nudge to get a StructuredOutput
 * call, and what the model had said before it did. Nothing downstream can
 * recover that: by the time the document reaches the session manager the
 * coerced `inquiry` is indistinguishable from a real one (NF17).
 *
 * Everything else on the stream is ignored — `system:thinking_tokens` alone
 * accounted for 198 of 211 lines on a measured two-sentence turn, and the
 * native JSONL already holds the full record.
 */
type StreamObservation =
  | { kind: 'result'; result: Partial<HeadlessResult> }
  | { kind: 'text'; role: 'user' | 'assistant'; text: string }

function observeClaudeStreamLine(line: string): StreamObservation | null {
  let ev: { type?: string; message?: unknown }
  try { ev = JSON.parse(line) } catch { return null }
  if (ev.type === 'result') {
    const result = parseClaudeResultLine(line)
    return result ? { kind: 'result', result } : null
  }
  if (ev.type !== 'user' && ev.type !== 'assistant') return null
  const text = messageText(ev.message)
  if (!text) return null
  return { kind: 'text', role: ev.type, text }
}

/** A live headless child plus the promise that settles on its exit.
 *  The promise is built at spawn time, so a late `awaitHeadlessExit` still
 *  observes the real exit code instead of racing an already-fired event. */
interface HeadlessProc {
  proc: ChildProcess
  exit: Promise<HeadlessResult>
}

export class ClaudeAdapter implements AgentAdapter {
  readonly name = 'claude'

  /** Live headless children, keyed by the synthetic handle name. An entry
   *  survives the child's exit so a late `awaitHeadlessExit` still sees the
   *  real result; it is removed once that result has been handed over (or
   *  on kill). Bounded by the session pool cap. */
  private readonly headless = new Map<string, HeadlessProc>()

  async spawn(config: SpawnConfig): Promise<TmuxHandle> {
    // `?? true` — a spawn payload without the field is a tmux spawn.
    if (!resolveUseTmux(config.useTmux)) return this.spawnHeadless(config)

    const claudeUuid = crypto.randomUUID()
    const remoteOn = config.remote?.mode === 'on'
    const tmuxName = `orchestron-${claudeUuid.slice(0, 8)}${remoteOn ? REMOTE_SUFFIX : ''}`
    const jsonlPath = claudeTranscriptPath(config.workspace, config.configDir, claudeUuid)

    const argv = buildArgv({
      model: config.model,
      effort: config.effort,
      name: config.name,
      configDir: config.configDir,
      mcpConfigPath: config.mcpConfigPath,
      remote: config.remote,
      sessionMode: { type: 'new', uuid: claudeUuid },
    })

    // Only pass override vars, not full process.env — tmux -e sets these.
    // See buildClaudeEnv for why the default dir is left inherited.
    const env = buildClaudeEnv(config.configDir)

    const [cmd, ...args] = argv
    await tmux.newSession(tmuxName, [cmd!, ...args], config.workspace, env, ...(remoteOn ? [REMOTE_WINDOW] : []))

    return { tmuxName, claudeUuid, jsonlPath }
  }

  /**
   * Headless spawn: one-shot `claude -p`. The prompt is in argv, so the run
   * starts immediately and needs no TUI-ready wait and no paste.
   *
   * The session id is pre-assigned via `--session-id`, which makes the
   * native JSONL path fully known up front — the caller can tail it right
   * away, exactly as it does for a tmux session.
   */
  private spawnHeadless(config: SpawnConfig): TmuxHandle {
    const claudeUuid = crypto.randomUUID()
    const handleName = `headless-${claudeUuid.slice(0, 8)}`
    const jsonlPath = claudeTranscriptPath(config.workspace, config.configDir, claudeUuid)

    const argv = buildHeadlessArgv({
      prompt: config.initialPrompt,
      model: config.model,
      effort: config.effort,
      name: config.name,
      mcpConfigPath: config.mcpConfigPath,
      structuredOutput: !!config.outputSchemaPath,
      sessionMode: { type: 'new', uuid: claudeUuid },
    })

    const handle: TmuxHandle = { tmuxName: handleName, claudeUuid, jsonlPath, headless: true }
    this.startHeadless(handle, argv, config.workspace, config.configDir)
    return handle
  }

  /** Launch the child and register the promise that resolves on its exit.
   *  Shared by spawnHeadless and (future) headless resume. */
  private startHeadless(
    handle: TmuxHandle,
    argv: string[],
    workspace: string,
    configDir: string | undefined,
  ): void {
    const [cmd, ...args] = argv
    // Headless inherits the full environment (unlike tmux, which gets only
    // overrides via `-e`) — the child needs PATH, HOME and the rest.
    const override = buildClaudeEnv(configDir)
    const proc = spawnProcess(cmd!, args, {
      cwd: expandHome(workspace),
      env: override ? { ...process.env, ...override } : process.env,
      // stdin closed: `-p` must not sit waiting on it. stdout/stderr piped
      // and drained below — an unread pipe fills at ~64KB and wedges the child.
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const exit = new Promise<HeadlessResult>((resolve) => {
      const collected: Partial<HeadlessResult> = {}
      let stdoutTail = ''
      let stderrTail = ''
      // Inquiry provenance, accumulated as the stream arrives — see
      // observeClaudeStreamLine and isCoercedInquiry (NF17).
      let assistantRun = ''
      let enforceNudged = false
      let preNudgeAssistantText: string | undefined

      const observe = (line: string) => {
        const obs = observeClaudeStreamLine(line)
        if (!obs) return
        if (obs.kind === 'result') {
          Object.assign(collected, obs.result)
          return
        }
        if (obs.role === 'assistant') {
          assistantRun = assistantRun ? `${assistantRun}\n${obs.text}` : obs.text
          return
        }
        if (!obs.text.startsWith(STRUCTURED_OUTPUT_ENFORCE_PREFIX)) return
        // Only the FIRST nudge is evidence. After it, everything the model
        // says is under duress, so a later nudge must not overwrite the last
        // thing it said while it still believed the turn was over.
        if (!enforceNudged) preNudgeAssistantText = assistantRun
        enforceNudged = true
        assistantRun = ''
      }

      proc.stdout?.setEncoding('utf8')
      proc.stdout?.on('data', (chunk: string) => {
        // stream-json is newline-delimited; keep the trailing partial line.
        stdoutTail += chunk
        const lines = stdoutTail.split('\n')
        stdoutTail = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          observe(line)
        }
      })
      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES)
      })

      const settle = (exitCode: number | null) => {
        // Flush a final line that arrived without a trailing newline.
        if (stdoutTail.trim()) observe(stdoutTail)
        resolve({
          ...collected,
          exitCode,
          stderr: stderrTail.trim() || undefined,
          // Left absent rather than `false` when no nudge was seen: the field
          // means "this harness reported one", and Codex never will.
          ...(enforceNudged ? { enforceNudged: true, preNudgeAssistantText } : {}),
        })
      }

      proc.on('close', (code) => settle(code))
      // spawn failure (ENOENT etc) never emits 'close' — resolve with the
      // reason as stderr so the session surfaces something actionable.
      proc.on('error', (err) => {
        stderrTail = (stderrTail + `\n${err.message}`).slice(-STDERR_TAIL_BYTES)
        settle(null)
      })
    })

    this.headless.set(handle.tmuxName, { proc, exit })
  }

  /**
   * One headless turn against an existing conversation: `claude -p --resume`.
   *
   * This is both the multi-turn send path and the cross-mode reopen path —
   * `-p --resume <uuid>` and interactive `--resume <uuid>` read the same
   * JSONL store, so a session started either way can continue as the other
   * (verified on 2.1.266; see scratchpad/headless-phase2-verification.md).
   *
   * The session id does NOT change: Claude appends to the same
   * `<uuid>.jsonl`, so `claudeUuid`, `jsonlPath` and `cwdSlug` on the record
   * stay valid across every turn and the transcript tailer never has to
   * re-point. Only the handle name is fresh, so each turn's child has its own
   * key in the registry and a kill aimed at turn N cannot reap turn N+1.
   */
  private resumeHeadless(sessionUuid: string, config: ResumeConfig): TmuxHandle {
    if (!config.prompt) {
      throw new Error('Headless resume needs a prompt — a `claude -p` invocation has nothing to run without one')
    }
    const handleName = `headless-${sessionUuid.slice(0, 8)}-${crypto.randomBytes(3).toString('hex')}`
    const argv = buildHeadlessArgv({
      prompt: config.prompt,
      model: config.model,
      effort: config.effort,
      name: config.name,
      mcpConfigPath: config.mcpConfigPath,
      structuredOutput: !!config.outputSchemaPath,
      sessionMode: { type: 'resume', uuid: sessionUuid },
    })

    const handle: TmuxHandle = {
      tmuxName: handleName,
      claudeUuid: sessionUuid,
      jsonlPath: claudeTranscriptPath(config.workspace, config.configDir, sessionUuid),
      headless: true,
    }
    this.startHeadless(handle, argv, config.workspace, config.configDir)
    return handle
  }

  /** Resolve when the headless child for `handle` exits. Safe to call at any
   *  time — the promise was created at spawn, so it does not race the exit.
   *  Returns `{ exitCode: null }` for an unknown handle (already consumed,
   *  or an API restart lost the in-memory registry). */
  async awaitHeadlessExit(handle: TmuxHandle): Promise<HeadlessResult> {
    const entry = this.headless.get(handle.tmuxName)
    if (!entry) return { exitCode: null }
    const result = await entry.exit
    this.headless.delete(handle.tmuxName)
    return result
  }

  async resume(sessionUuid: string, config: ResumeConfig): Promise<TmuxHandle> {
    // `?? true` — a resume config without the field resumes into tmux.
    if (!resolveUseTmux(config.useTmux)) return this.resumeHeadless(sessionUuid, config)

    // Use a fresh random suffix so re-opening the same session multiple times
    // doesn't collide on the tmux name (previous impl appended '-resume' which
    // wasn't unique across reopens).
    const remoteOn = config.remote?.mode === 'on'
    const tmuxName = `orchestron-${sessionUuid.slice(0, 8)}-${crypto.randomBytes(3).toString('hex')}${remoteOn ? REMOTE_SUFFIX : ''}`
    // Claude writes the resumed transcript back to its ORIGINAL JSONL path
    // (same UUID, same mangled cwd) — reuse claudeTranscriptPath so the
    // orchestron tailer + metrics find the same file.
    const jsonlPath = claudeTranscriptPath(config.workspace, config.configDir, sessionUuid)

    const argv = buildArgv({
      model: config.model,
      effort: config.effort,
      name: config.name,
      configDir: config.configDir,
      mcpConfigPath: config.mcpConfigPath,
      remote: config.remote,
      sessionMode: { type: 'resume', uuid: sessionUuid },
    })

    // Only pass override vars, not full process.env — tmux -e sets these.
    // See buildClaudeEnv for why the default dir is left inherited.
    const env = buildClaudeEnv(config.configDir)

    const [cmd, ...args] = argv
    await tmux.newSession(tmuxName, [cmd!, ...args], config.workspace, env, ...(remoteOn ? [REMOTE_WINDOW] : []))

    return { tmuxName, claudeUuid: sessionUuid, jsonlPath }
  }

  async waitTuiReady(handle: TmuxHandle, timeoutMs: number): Promise<void> {
    // Headless has no TUI and no interstitials — `-p` skips the trust dialog.
    if (handle.headless) return
    const deadline = Date.now() + timeoutMs
    let lastDismissAt = 0
    while (Date.now() < deadline) {
      const pane = await tmux.capturePane(handle.tmuxName)

      // Before any key is pressed: this one is for a person to answer, and
      // the interstitial handling below would answer it.
      if (this.remote.launchedOn(handle) && REMOTE_APPROVAL_RES.every((re) => re.test(pane))) {
        await tmux.killSession(handle.tmuxName)
        throw new Error(
          'Claude Code asks for a one-time approval before Remote Control can be used on this machine. ' +
            'Run `claude --remote-control` in a terminal here (with the same CLAUDE_CONFIG_DIR, if the project sets one), ' +
            'choose "Enable Remote Control", then open the session again.',
        )
      }

      // Order matters: dismiss interstitials FIRST, then check ready.
      // Status bar (TUI_READY_RE) can render while interstitial still overlays input.
      const hasTrust = TRUST_PROMPT_RE.test(pane)
      const hasMenu = MENU_INTERSTITIAL_RE.test(pane)
      // Text of the conversation can say so too.
      const hasEscDismissable = ESC_DISMISS_RE.test(pane) && !inputLineShown(pane)
      const canDismiss = Date.now() - lastDismissAt > 1500

      if (hasTrust && canDismiss) {
        // Default cursor on "No, exit" — Down to "Yes, I trust", then Enter
        await tmux.sendKeys(handle.tmuxName, 'Down')
        await new Promise<void>((resolve) => setTimeout(resolve, 300))
        await tmux.sendKeys(handle.tmuxName, 'Enter')
        lastDismissAt = Date.now()
      } else if (hasMenu && canDismiss) {
        // Numbered menu (theme picker, "Teach auto mode?" etc) — Enter accepts default
        await tmux.sendKeys(handle.tmuxName, 'Enter')
        lastDismissAt = Date.now()
      } else if (hasEscDismissable && canDismiss) {
        // Checkbox wizard / dismissable modal — Esc closes it
        await tmux.sendKeys(handle.tmuxName, 'Escape')
        lastDismissAt = Date.now()
      } else if ((TUI_READY_RE.test(pane) || inputLineShown(pane)) && !hasTrust && !hasMenu && !hasEscDismissable) {
        // Only mark ready if NO interstitial still present
        return
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 400))
    }
    throw new Error(`waitTuiReady timeout after ${timeoutMs}ms for session ${handle.tmuxName}`)
  }

  readonly remote = {
    launchedOn: (handle: TmuxHandle): boolean => handle.tmuxName.endsWith(REMOTE_SUFFIX),

    atRest: async (handle: TmuxHandle): Promise<boolean> => {
      const pane = await tmux.capturePane(handle.tmuxName)
      const modal = [TRUST_PROMPT_RE, MENU_INTERSTITIAL_RE, ESC_DISMISS_RE].some((re) => re.test(pane))
      return TUI_READY_RE.test(pane) && !modal && !/esc to interrupt/i.test(pane)
    },

    /** Read off the `/rc` indicator in Claude's footer, the only sign there is
     *  before the first prompt. */
    state: async (handle: TmuxHandle): Promise<'connecting' | 'connected' | 'failed' | 'unknown'> => {
      const indicator = /(?:^|\s)\/rc\b[^\S\n]*(failed|reconnecting|connecting)?/m.exec(footerOf(await tmux.capturePane(handle.tmuxName)))
      if (!indicator) return 'unknown'
      if (indicator[1] === 'failed') return 'failed'
      return indicator[1] ? 'connecting' : 'connected'
    },
  }

  /** Tail of the typing queue per pane. Two writers at once would mix their
   *  text into one line. */
  private readonly typing = new Map<string, Promise<unknown>>()
  /** The last few prompts typed per pane. Claude's transcript only has them
   *  once its prompt hooks are done, and long ones don't fit on the screen. */
  private readonly typed = new Map<string, string[]>()

  private whileTyping<T>(pane: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.typing.get(pane) ?? Promise.resolve()).then(fn, fn)
    const settled: Promise<unknown> = run.catch(() => {}).then(() => {
      if (this.typing.get(pane) === settled) this.typing.delete(pane)
    })
    this.typing.set(pane, settled)
    return run
  }

  /**
   * Type `/rename <name>` into an open session. Claude takes it at once, also in
   * the middle of a turn, which goes on as if nothing happened.
   *
   * Enter is pressed only once the input line holds the command and nothing
   * else. Someone attached to the pane may have a half-written prompt there,
   * and submitting that is far worse than a name that updates later.
   */
  async rename(handle: TmuxHandle, name: string): Promise<boolean> {
    if (handle.headless) return false
    return this.whileTyping(handle.tmuxName, async () => {
      if (!inputLineShown(await tmux.capturePane(handle.tmuxName))) return false

      const command = `/rename ${name}`
      const typed = squash(command)
      const input = async () => inputText(await tmux.capturePane(handle.tmuxName))
      await tmux.pasteText(handle.tmuxName, command)
      const deadline = Date.now() + 2_000
      let line: string | null
      do {
        await pause(100)
        line = await input()
      } while (!line?.endsWith(typed) && Date.now() < deadline)

      if (line === typed) {
        await tmux.sendKeys(handle.tmuxName, 'Enter')
        const taken = Date.now() + 3_000
        do {
          if (await input() !== typed) return true
          await pause(50)
        } while (Date.now() < taken)
      }
      await tmux.backspace(handle.tmuxName, command.length)
      return false
    })
  }

  async dialogOpen(handle: TmuxHandle): Promise<boolean> {
    if (inputLineShown(await tmux.capturePane(handle.tmuxName))) return false
    // It may just have been drawing.
    await new Promise((r) => setTimeout(r, 300))
    return !inputLineShown(await tmux.capturePane(handle.tmuxName))
  }

  async atWork(handle: TmuxHandle): Promise<boolean> {
    // The line that says so turns, in about a second and a half, so look a few
    // times in between. Its words change all the time, and what the footer says
    // about Esc is cut off in a narrow pane. Below the input line, someone's
    // own status line may have a clock.
    const look = async () => {
      const pane = await tmux.capturePane(handle.tmuxName)
      const input = pane.search(/^─{3}.*\n[❯!]/m)
      return input < 0 ? { rest: pane, says: false } : { rest: pane.slice(0, input), says: /esc to interrupt/.test(pane.slice(input)) }
    }
    const before = await look()
    for (let i = 0; i < 8 && !before.says; i++) {
      await pause(190)
      if ((await look()).rest !== before.rest) return true
    }
    return before.says
  }

  async interrupt(handle: TmuxHandle, prompt: string | null, queued: boolean): Promise<boolean> {
    return this.whileTyping(handle.tmuxName, async () => {
      const look = () => tmux.capturePane(handle.tmuxName)
      const pane = await look()
      // One that was not typed by us is on screen, or else in the transcript.
      const prompts = [...this.typed.get(handle.tmuxName) ?? [], ...shownPrompts(pane), ...prompt ? [prompt] : []]
      const before = inputText(pane)
      const goesOn = queued || before === 'Pressuptoeditqueuedmessages'
      await tmux.sendKeys(handle.tmuxName, 'Escape')

      // Before it has written anything, Claude takes the prompt back and puts
      // it on the input line, behind what someone is writing there. Otherwise
      // it says that it was interrupted, or just comes to rest.
      const rest = (now: string | null) => (now && before && now.startsWith(before) ? now.slice(before.length) : now)
      const putBack = (now: string | null) => !!now && now !== before && prompts.some((p) => isFrom(p, rest(now)!))
      const within = async (ms: number, done: (pane: string) => boolean, atRest = 1_000) => {
        const deadline = Date.now() + ms
        let now = await look()
        let since = Date.now()
        while (!done(now) && Date.now() < deadline && (now === pane || Date.now() - since < atRest)) {
          await pause(100)
          const next = await look()
          if (next !== now) since = Date.now()
          now = next
        }
        return inputText(now)
      }
      const cuts = (text: string) => text.split('Interrupted ·').length
      let now = await within(6_000, (text) => putBack(inputText(text)) || cuts(text) > cuts(pane))

      for (let i = 0; i < 100 && putBack(now); i++) {
        const last = now
        if (goesOn || rest(now) !== now) {
          // Esc would stop the next turn, or clear what someone is writing.
          // The spaces don't count here, so this is never too many.
          await tmux.backspace(handle.tmuxName, rest(now)!.replace(FOLDED_RE, 'x').length)
        } else {
          // Twice clears the line and keeps it in the history. On an empty one
          // it would open a dialog, so only while the text is there.
          await tmux.sendKeys(handle.tmuxName, 'Escape')
          await pause(100)
          await tmux.sendKeys(handle.tmuxName, 'Escape')
        }
        now = await within(3_000, (text) => inputText(text) !== last, 3_000)
        if (now === last && i >= 2) break
      }
      return goesOn
    })
  }

  async closeDialog(handle: TmuxHandle): Promise<boolean> {
    // One Esc may only leave a menu or a search field within the dialog.
    for (let i = 0; i < 4; i++) {
      if (!await this.dialogOpen(handle)) return true
      await tmux.sendKeys(handle.tmuxName, 'Escape')
      await new Promise((r) => setTimeout(r, 400))
    }
    return !await this.dialogOpen(handle)
  }

  async sendPrompt(handle: TmuxHandle, prompt: string): Promise<void> {
    if (handle.headless) {
      // A headless turn carries its prompt in argv; there is no live process
      // to paste into. Follow-up turns go through `resume({useTmux: false,
      // prompt})`, which starts a fresh child — session-manager routes them
      // there, so reaching here is a bug in a caller, not a user action.
      throw new Error('Headless turns take their prompt in argv — use resume({ useTmux: false, prompt }) for a follow-up turn')
    }
    await this.whileTyping(handle.tmuxName, () => this.typePrompt(handle, prompt))
  }

  private async typePrompt(handle: TmuxHandle, prompt: string): Promise<void> {
    this.typed.set(handle.tmuxName, [...this.typed.get(handle.tmuxName) ?? [], prompt].slice(-10))
    await tmux.typeText(handle.tmuxName, prompt)

    // Wait for the end of it to actually appear in the input line, then wait a
    // beat more for the TUI to settle (welcome banners, MCP-auth warnings)
    // before pressing Enter. Otherwise Enter races the text or gets
    // consumed by a still-settling banner and the prompt sits stuck.
    const marker = squash(prompt).slice(-40)
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline) {
      const pane = await tmux.capturePane(handle.tmuxName)
      if (marker && squash(pane).includes(marker)) break
      await new Promise((r) => setTimeout(r, 100))
    }
    // Small settle delay after the text is visible — TUI may still be
    // absorbing the redraw.
    await new Promise((r) => setTimeout(r, 250))
    await tmux.sendKeys(handle.tmuxName, 'Enter')

    // Until Claude has taken it, an interrupt could not tell it from something
    // that is being written there.
    const taken = Date.now() + 3_000
    while (Date.now() < taken && marker && inputText(await tmux.capturePane(handle.tmuxName))?.endsWith(marker)) {
      await pause(50)
    }
  }

  async kill(handle: TmuxHandle): Promise<void> {
    if (handle.headless) {
      const entry = this.headless.get(handle.tmuxName)
      if (entry) {
        // SIGTERM lets claude flush its JSONL; the exit promise settles from
        // the resulting 'close'. Dropping the entry here is safe because
        // whoever awaits it already holds the promise.
        entry.proc.kill('SIGTERM')
        this.headless.delete(handle.tmuxName)
      }
      return
    }
    this.typed.delete(handle.tmuxName)
    await tmux.killSession(handle.tmuxName)
  }
}
