/**
 * Codex CLI adapter — interactive tmux (default) and headless.
 *
 * HEADLESS MODE (`useTmux === false`): one-shot `codex exec` child process.
 * Unlike Claude there is no `--session-id` to pre-assign, so codex mints the
 * thread id itself and announces it on the first `--json` line
 * (`{"type":"thread.started","thread_id":...}`). The adapter parses that and
 * reports it back through HeadlessResult.sessionId so the session-manager can
 * patch the record — without it, resume and transcript lookup are both dead.
 *
 * `codex exec` DOES write a rollout JSONL (unlike the interactive TUI, which
 * only writes SQLite), at the usual
 * <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<thread_id>.jsonl — verified
 * on codex-cli 0.153.4. That file is the transcript SSOT; orchestron drains
 * stdout for the thread id and final message but tees nothing to disk.
 *
 * DESIGN DECISIONS (2026-09-06):
 * - Interactive TUI (not `codex exec`) — live mid-turn streaming + no cold-
 *   start latency per turn. Same rationale as Claude adapter.
 * - Fork + Archive are orchestron-level concepts only. Do NOT invoke codex's
 *   native `codex fork` / `codex archive` — those touch codex's own session
 *   registry, which we don't want to disturb. Fork orchestron-side spawns
 *   another tmux against the SAME codexSessionId (mirror of Claude sharing
 *   claudeSessionUuid across forks).
 * - Codex assigns its own session UUID (v7, timestamp-prefixed). Adapter
 *   MUST capture it from the TUI/rollout after spawn — cannot pre-assign.
 *
 * VERIFIED (probed 2026-09-06):
 * - Rollout path: <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<iso-ts>-<uuid>.jsonl
 * - Rollout format: JSONL {timestamp, ordinal, type, payload}
 *   types: session_meta | event_msg | response_item | token_usage_record
 *          | turn_context | world_state
 * - Trust prompt on first workspace: numbered menu, default on "Yes, continue",
 *   Enter accepts. Persists in ~/.codex/config.toml.
 * - Default model: gpt-6-astra
 * - Sandbox flags: --sandbox danger-full-access + --ask-for-approval never
 *   ≈ Claude's --permission-mode bypassPermissions.
 *
 * STILL TODO(probe):
 * - Session ID capture strategy — regex from initial TUI banner? Watch rollout dir?
 * - MCP config surface — config.toml [mcp_servers] section, per-session dir
 * - Turn boundary detection in rollout — analog of Claude's turn_duration event
 */
import crypto from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import Database from 'better-sqlite3'
import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'
import type {
  AgentAdapter, SpawnConfig, ResumeConfig, TmuxHandle, HeadlessResult, TokenUsage,
} from '@agent-hq-orchestron/shared'
import { resolveUseTmux } from '@agent-hq-orchestron/shared'
import * as tmux from './tmux.js'

// Ready marker: codex TUI banner shows `>_ OpenAI Codex (v0.x.y)` in a box
// with a `› Ask Codex to do anything` prompt row underneath. Match on either.
const TUI_READY_RE = /OpenAI Codex \(v[0-9]|Ask Codex to do anything/

// Trust folder: numbered menu, default on "Yes, continue". Enter accepts.
// Persisted in ~/.codex/config.toml [projects."<workspace>"] trust_level.
const TRUST_PROMPT_RE = /Do you trust the contents|1\.\s*Yes,\s*continue/

// TODO(probe): sandbox approval prompt shape when user runs shell commands
// that exceed sandbox mode. Placeholder — may only appear with
// --ask-for-approval on-request (we pass 'never').
const SANDBOX_PROMPT_RE = /Approve this command|allow.*shell|Confirm sandbox/i

// Generic esc-dismissable modal.
const ESC_DISMISS_RE = /Esc to (cancel|dismiss|close)/i

// Extract the codex-assigned session UUID from the TUI banner or rollout
// header. Codex prints it in `codex exec` header ("session id: <uuid>");
// for interactive TUI we may need to watch the rollout directory instead.
// UUID v7 pattern (timestamp-prefixed) — match anywhere in pane text.
const SESSION_ID_RE = /session id:\s*([0-9a-f-]{36})/i

/** Effective CODEX_HOME — falls back to env var, then default ~/.codex.
 *  Analog of effectiveClaudeConfigDir. Exported for session-manager to
 *  persist in SessionMetadata.configDir at spawn time. */
export function effectiveCodexHome(explicit?: string): string {
  return expandHome(explicit ?? process.env['CODEX_HOME'] ?? path.join(os.homedir(), '.codex'))
}

function expandHome(p: string): string {
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  if (p === '~') return os.homedir()
  return p
}

/**
 * Compute the rollout JSONL file path codex writes to.
 * VERIFIED path pattern:
 *   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl
 *
 * Since the ISO timestamp is unknown until codex writes the file, this
 * helper GLOBS by suffix (session uuid). Returns null if not found yet —
 * caller should retry or wait after spawn.
 */
export async function findCodexRolloutPath(codexHome: string | undefined, sessionId: string): Promise<string | null> {
  const baseDir = effectiveCodexHome(codexHome)
  const sessionsDir = path.join(baseDir, 'sessions')
  const { readdir, stat } = await import('node:fs/promises')

  // Walk YYYY/MM/DD tree — small (few dirs per year) so cheap.
  // Fast path: most recent activity is today, walk newest-first.
  async function walk(dir: string, depth: number): Promise<string | null> {
    let entries: string[]
    try { entries = (await readdir(dir)).sort().reverse() } catch { return null }
    for (const entry of entries) {
      const full = path.join(dir, entry)
      if (depth < 3) {
        const s = await stat(full).catch(() => null)
        if (s?.isDirectory()) {
          const found = await walk(full, depth + 1)
          if (found) return found
        }
      } else if (entry.endsWith(`-${sessionId}.jsonl`)) {
        return full
      }
    }
    return null
  }
  return walk(sessionsDir, 0)
}

function buildArgv(opts: {
  model?: string
  workspace: string
  sessionMode: { type: 'new' } | { type: 'resume'; sessionId: string }
  bypassApprovals?: boolean
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  mcpConfigInline?: string[]
}): string[] {
  // Root command vs `codex resume` subcommand. Interactive TUI = root
  // command with prompt-less start; resume = `codex resume <uuid>`.
  const argv: string[] = ['codex']
  if (opts.sessionMode.type === 'resume') {
    argv.push('resume', opts.sessionMode.sessionId)
  }

  // MCP inline config overrides (`-c mcp_servers.NAME.*=VALUE`) — must come
  // BEFORE other flags so codex sees them at config-parse time.
  if (opts.mcpConfigInline && opts.mcpConfigInline.length > 0) {
    argv.push(...opts.mcpConfigInline)
  }

  if (opts.model) argv.push('--model', opts.model)

  // Interactive TUI in tmux — inline mode preserves scrollback for orchestron
  // pane capture. Root command doesn't accept --skip-git-repo-check (that's
  // only under `exec` subcommand); we rely on trust-prompt auto-dismiss.
  argv.push('--no-alt-screen')

  // Sandbox + approval: YOLO mode = bypass everything, analog of Claude's
  // --permission-mode bypassPermissions. Otherwise use sandbox flag +
  // ask-for-approval never so codex doesn't block on shell prompts.
  if (opts.bypassApprovals) {
    argv.push('--dangerously-bypass-approvals-and-sandbox')
  } else {
    argv.push('--sandbox', opts.sandbox ?? 'workspace-write')
    argv.push('--ask-for-approval', 'never')
  }

  return argv
}

/** Keep at most this many bytes of the child's stderr for `failureReason`. */
const STDERR_TAIL_BYTES = 8 * 1024

/** Build argv for a headless `codex exec` run, or for resuming one.
 *
 *  Codex's terminology differs from Claude's: the resumable id is a
 *  `thread_id`, and the resume form is the `resume` SUBCOMMAND of `exec`
 *  (`codex exec resume <thread_id> <prompt>`), not a flag. */
export function buildCodexExecArgv(opts: {
  prompt: string
  model?: string
  effort?: string
  mcpConfigInline?: string[]
  /** Path to the structured-output schema on disk. Codex's `--output-schema`
   *  takes a FILE (unlike Claude's `--json-schema`, which takes the document
   *  inline), so this is the path the session-manager wrote. Unset disables
   *  structured output for the run. */
  outputSchemaPath?: string
  sessionMode?: { type: 'new' } | { type: 'resume'; threadId: string }
}): string[] {
  const argv: string[] = ['codex', 'exec']
  if (opts.sessionMode?.type === 'resume') argv.push('resume', opts.sessionMode.threadId)

  // MCP inline overrides must precede other flags so codex sees them at
  // config-parse time (same ordering rule as the tmux path).
  if (opts.mcpConfigInline && opts.mcpConfigInline.length > 0) argv.push(...opts.mcpConfigInline)

  if (opts.model) argv.push('--model', opts.model)
  // Codex has no --effort flag; reasoning effort is a config override.
  if (opts.effort) argv.push('-c', `model_reasoning_effort="${opts.effort}"`)

  // Analogue of claude's --permission-mode bypassPermissions.
  argv.push('--dangerously-bypass-approvals-and-sandbox')
  // JSONL events on stdout — the only channel that carries the thread id.
  argv.push('--json')
  // Workspaces are not always git repos; the tmux path relies on the trust
  // prompt auto-dismiss, which `exec` has no equivalent for.
  argv.push('--skip-git-repo-check')

  // Strict-mode schema: `additionalProperties: false` everywhere and every
  // property in `required`, which is what codex/OpenAI structured output
  // demands. Same document Claude gets inline.
  if (opts.outputSchemaPath) argv.push('--output-schema', opts.outputSchemaPath)

  argv.push('--', opts.prompt)
  return argv
}

/** CODEX_HOME override for a spawn, or undefined when the effective home is
 *  the harness default. Same keychain reasoning as buildClaudeEnv — passing
 *  CODEX_HOME=~/.codex explicitly selects a hashed keychain entry the user
 *  never authenticated, and codex re-prompts for OAuth. */
export function buildCodexEnv(configDir: string | undefined): NodeJS.ProcessEnv | undefined {
  const defaultDir = path.join(os.homedir(), '.codex')
  const expanded = configDir ? expandHome(configDir) : undefined
  return expanded && expanded !== defaultDir ? { CODEX_HOME: expanded } : undefined
}

/** Parse one `codex exec --json` event line. Three of them matter:
 *   thread.started  → thread_id (the resumable session id)
 *   item.completed  → agent_message text (final response; last one wins)
 *   turn.completed  → usage totals */
function parseCodexExecLine(line: string): Partial<HeadlessResult> | null {
  let ev: {
    type?: string
    thread_id?: string
    item?: { type?: string; text?: string }
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cached_input_tokens?: number
      cache_write_input_tokens?: number
    }
  }
  try { ev = JSON.parse(line) } catch { return null }

  if (ev.type === 'thread.started' && ev.thread_id) return { sessionId: ev.thread_id }
  if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
    return { finalResponse: ev.item.text }
  }
  if (ev.type === 'turn.completed' && ev.usage) {
    const usage: TokenUsage = {
      input: ev.usage.input_tokens ?? 0,
      output: ev.usage.output_tokens ?? 0,
    }
    if (ev.usage.cached_input_tokens != null) usage.cacheRead = ev.usage.cached_input_tokens
    if (ev.usage.cache_write_input_tokens != null) usage.cacheCreation = ev.usage.cache_write_input_tokens
    return { tokenUsage: usage }
  }
  return null
}

interface HeadlessProc {
  proc: ChildProcess
  exit: Promise<HeadlessResult>
}

export class CodexAdapter implements AgentAdapter {
  readonly name = 'codex'

  /** Live headless children keyed by the synthetic handle name. See the
   *  matching field on ClaudeAdapter for lifetime rules. */
  private readonly headless = new Map<string, HeadlessProc>()

  async spawn(config: SpawnConfig): Promise<TmuxHandle> {
    // `?? true` — a spawn payload without the field is a tmux spawn.
    if (!resolveUseTmux(config.useTmux)) return this.spawnHeadless(config)

    // Codex assigns the session UUID (v7 timestamp-prefixed). We generate a
    // temporary tmux name using a random tag, then reconcile the real
    // codexSessionId after TUI is ready by scanning the rollout directory.
    const tmpTag = crypto.randomBytes(4).toString('hex')
    const tmuxName = `orchestron-codex-${tmpTag}`

    const argv = buildArgv({
      model: config.model,
      workspace: config.workspace,
      sessionMode: { type: 'new' },
      bypassApprovals: true,
      mcpConfigInline: config.mcpConfigInline,
    })

    // See buildCodexEnv for why the default home is left inherited.
    const env = buildCodexEnv(config.configDir)

    const [cmd, ...args] = argv
    await tmux.newSession(tmuxName, [cmd!, ...args], config.workspace, env)

    // Placeholder handle — caller must call captureSessionId() after
    // waitTuiReady to populate the real claudeUuid + jsonlPath. Placeholder
    // values here are best-effort; downstream code should treat as pending.
    return { tmuxName, claudeUuid: '', jsonlPath: '' }
  }

  /**
   * Headless spawn: one-shot `codex exec`. Starts immediately (prompt is in
   * argv) — no TUI wait, no paste.
   *
   * `claudeUuid` and `jsonlPath` come back empty because codex only reveals
   * its thread id once the process starts streaming. The session-manager
   * fills them in from HeadlessResult.sessionId when the run finishes.
   */
  private spawnHeadless(config: SpawnConfig): TmuxHandle {
    const handleName = `headless-codex-${crypto.randomBytes(4).toString('hex')}`
    const argv = buildCodexExecArgv({
      prompt: config.initialPrompt,
      model: config.model,
      effort: config.effort,
      mcpConfigInline: config.mcpConfigInline,
      outputSchemaPath: config.outputSchemaPath,
      sessionMode: { type: 'new' },
    })

    const handle: TmuxHandle = { tmuxName: handleName, claudeUuid: '', jsonlPath: '', headless: true }
    this.startHeadless(handle, argv, config.workspace, config.configDir)
    return handle
  }

  /** Launch the child and register the promise that settles on its exit. */
  private startHeadless(
    handle: TmuxHandle,
    argv: string[],
    workspace: string,
    configDir: string | undefined,
  ): void {
    const [cmd, ...args] = argv
    const override = buildCodexEnv(configDir)
    const proc = spawnProcess(cmd!, args, {
      cwd: expandHome(workspace),
      env: override ? { ...process.env, ...override } : process.env,
      // stdin closed — otherwise `codex exec` waits on it ("Reading
      // additional input from stdin..."). stdout/stderr drained below.
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const exit = new Promise<HeadlessResult>((resolve) => {
      const collected: Partial<HeadlessResult> = {}
      let stdoutTail = ''
      let stderrTail = ''

      proc.stdout?.setEncoding('utf8')
      proc.stdout?.on('data', (chunk: string) => {
        stdoutTail += chunk
        const lines = stdoutTail.split('\n')
        stdoutTail = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const parsed = parseCodexExecLine(line)
          if (parsed) Object.assign(collected, parsed)
        }
      })
      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES)
      })

      const settle = (exitCode: number | null) => {
        if (stdoutTail.trim()) {
          const parsed = parseCodexExecLine(stdoutTail)
          if (parsed) Object.assign(collected, parsed)
        }
        resolve({ ...collected, exitCode, stderr: stderrTail.trim() || undefined })
      }

      proc.on('close', (code) => settle(code))
      proc.on('error', (err) => {
        stderrTail = (stderrTail + `\n${err.message}`).slice(-STDERR_TAIL_BYTES)
        settle(null)
      })
    })

    this.headless.set(handle.tmuxName, { proc, exit })
  }

  /**
   * One headless turn against an existing thread: `codex exec resume <id>`.
   *
   * Codex spells resume as a SUBCOMMAND of `exec` rather than a flag, and
   * calls the id a `thread_id`; otherwise this mirrors the Claude adapter.
   * The thread id is stable across turns and across modes — on 0.153.4 both
   * `codex exec` and the interactive TUI write the rollout JSONL *and* the
   * `thread_history` SQLite, so a thread started either way resumes as the
   * other (see scratchpad/headless-phase2-verification.md; this supersedes
   * the Phase 1 assumption that the two modes had separate stores).
   *
   * `jsonlPath` is resolved by globbing the rollout tree for the thread id,
   * which is why this one is async where Claude's is not — Claude can
   * compute its path arithmetically, Codex has a timestamp in the filename.
   */
  private async resumeHeadless(sessionUuid: string, config: ResumeConfig): Promise<TmuxHandle> {
    if (!config.prompt) {
      throw new Error('Headless resume needs a prompt — a `codex exec` invocation has nothing to run without one')
    }
    const handleName = `headless-codex-${crypto.randomBytes(4).toString('hex')}`
    const argv = buildCodexExecArgv({
      prompt: config.prompt,
      model: config.model,
      effort: config.effort,
      mcpConfigInline: config.mcpConfigInline,
      outputSchemaPath: config.outputSchemaPath,
      sessionMode: { type: 'resume', threadId: sessionUuid },
    })

    const handle: TmuxHandle = {
      tmuxName: handleName,
      claudeUuid: sessionUuid,
      jsonlPath: (await findCodexRolloutPath(config.configDir, sessionUuid)) ?? '',
      headless: true,
    }
    this.startHeadless(handle, argv, config.workspace, config.configDir)
    return handle
  }

  /** Resolve when the headless child for `handle` exits. See the Claude
   *  adapter's implementation for the no-race rationale. */
  async awaitHeadlessExit(handle: TmuxHandle): Promise<HeadlessResult> {
    const entry = this.headless.get(handle.tmuxName)
    if (!entry) return { exitCode: null }
    const result = await entry.exit
    this.headless.delete(handle.tmuxName)
    return result
  }

  /**
   * After a fresh spawn, capture the codex-assigned session UUID by scanning
   * the rollout directory for the newest rollout file. Called by session-
   * manager between waitTuiReady and status transition to 'waiting'.
   *
   * TODO(probe): confirm codex also prints session id in interactive TUI
   * header — if yes, parse from tmux.capturePane instead of dir scan.
   */
  async captureNewSessionId(handle: TmuxHandle, codexHome?: string, timeoutMs = 10_000, spawnedAfter?: number): Promise<{ sessionId: string; jsonlPath: string }> {
    // First try pane capture for `session id: <uuid>` line
    const pane = await tmux.capturePane(handle.tmuxName).catch(() => '')
    const paneMatch = SESSION_ID_RE.exec(pane)
    if (paneMatch?.[1]) {
      const sid = paneMatch[1]
      const jsonlPath = await findCodexRolloutPath(codexHome, sid) ?? ''
      if (jsonlPath) return { sessionId: sid, jsonlPath }
    }

    // Fallback A: SQLite thread_history — interactive TUI writes here on every turn.
    // Poll until a thread_id appears with created_at_ms > spawnedAfter, or timeout.
    const baseDir = effectiveCodexHome(codexHome)
    const dbPath = path.join(baseDir, 'thread_history_1.sqlite')
    const sqliteDeadline = Date.now() + timeoutMs
    while (Date.now() < sqliteDeadline) {
      try {
        const db = new Database(dbPath, { readonly: true, fileMustExist: true })
        db.pragma('journal_mode = WAL')
        const row = spawnedAfter !== undefined
          ? db.prepare(
              'SELECT thread_id FROM thread_items WHERE created_at_ms > ? ORDER BY created_at_ms DESC LIMIT 1'
            ).get(spawnedAfter) as { thread_id: string } | undefined
          : db.prepare(
              'SELECT thread_id FROM thread_items ORDER BY created_at_ms DESC LIMIT 1'
            ).get() as { thread_id: string } | undefined
        db.close()
        if (row?.thread_id) return { sessionId: row.thread_id, jsonlPath: '' }
      } catch {
        // DB not yet created — keep polling
      }
      await new Promise((r) => setTimeout(r, 300))
    }

    // Fallback B: watch rollout dir for a NEW file (codex exec mode only).
    // Interactive TUI (codex --no-alt-screen) does NOT write JSONL rollout files —
    // those are only created by `codex exec`. When spawnedAfter is set we filter out
    // pre-existing files so a stale exec-mode rollout is not mistaken for this session.
    // If no matching file appears within timeoutMs, return empty (caller keeps empty
    // ids and relies on idle-timeout for session lifecycle management).
    const sessionsDir = path.join(baseDir, 'sessions')
    const { readdir } = await import('node:fs/promises')

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      // Newest rollout file across YYYY/MM/DD tree, optionally newer than spawnedAfter
      async function newestRollout(dir: string, depth: number): Promise<{ path: string; mtime: number } | null> {
        let entries: string[]
        try { entries = (await readdir(dir)).sort().reverse() } catch { return null }
        for (const entry of entries) {
          const full = path.join(dir, entry)
          if (depth < 3) {
            const found = await newestRollout(full, depth + 1)
            if (found) return found
          } else if (entry.startsWith('rollout-') && entry.endsWith('.jsonl')) {
            const { stat } = await import('node:fs/promises')
            const s = await stat(full).catch(() => null)
            if (s && (spawnedAfter === undefined || s.mtimeMs > spawnedAfter)) {
              return { path: full, mtime: s.mtimeMs }
            }
          }
        }
        return null
      }
      const newest = await newestRollout(sessionsDir, 0)
      if (newest) {
        // Extract UUID from filename: rollout-<iso>-<uuid>.jsonl
        const m = /-([0-9a-f-]{36})\.jsonl$/i.exec(newest.path)
        if (m?.[1]) return { sessionId: m[1], jsonlPath: newest.path }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    // No session found within timeout.
    return { sessionId: '', jsonlPath: '' }
  }

  async resume(sessionUuid: string, config: ResumeConfig): Promise<TmuxHandle> {
    // `?? true` — a resume config without the field resumes into tmux.
    if (!resolveUseTmux(config.useTmux)) return this.resumeHeadless(sessionUuid, config)

    const tmuxName = `orchestron-codex-${sessionUuid.slice(0, 8)}-${crypto.randomBytes(3).toString('hex')}`

    const argv = buildArgv({
      model: config.model,
      workspace: config.workspace,
      sessionMode: { type: 'resume', sessionId: sessionUuid },
      bypassApprovals: true,
      mcpConfigInline: config.mcpConfigInline,
    })

    // See buildCodexEnv for why the default home is left inherited.
    const env = buildCodexEnv(config.configDir)

    const [cmd, ...args] = argv
    await tmux.newSession(tmuxName, [cmd!, ...args], config.workspace, env)

    // On resume, jsonlPath is the ORIGINAL rollout file (codex appends).
    // Look it up by glob — the file already exists from prior activity.
    const jsonlPath = await findCodexRolloutPath(config.configDir, sessionUuid) ?? ''
    return { tmuxName, claudeUuid: sessionUuid, jsonlPath }
  }

  async waitTuiReady(handle: TmuxHandle, timeoutMs: number): Promise<void> {
    // Headless has no TUI and no trust prompt — `exec` skips both.
    if (handle.headless) return
    // Same skeleton as ClaudeAdapter.waitTuiReady — regexes TBD per codex TUI.
    const deadline = Date.now() + timeoutMs
    let lastDismissAt = 0
    while (Date.now() < deadline) {
      const pane = await tmux.capturePane(handle.tmuxName)

      const hasTrust = TRUST_PROMPT_RE.test(pane)
      const hasSandbox = SANDBOX_PROMPT_RE.test(pane)
      const hasEscDismissable = ESC_DISMISS_RE.test(pane)
      const canDismiss = Date.now() - lastDismissAt > 1500

      if (hasTrust && canDismiss) {
        // Codex trust: numbered menu, default cursor already on "Yes,
        // continue" (marked with ›). Enter accepts.
        await tmux.sendKeys(handle.tmuxName, 'Enter')
        lastDismissAt = Date.now()
      } else if (hasSandbox && canDismiss) {
        // TODO(probe): sandbox approvals may be y/n or Enter-to-approve.
        await tmux.sendKeys(handle.tmuxName, 'Enter')
        lastDismissAt = Date.now()
      } else if (hasEscDismissable && canDismiss) {
        await tmux.sendKeys(handle.tmuxName, 'Escape')
        lastDismissAt = Date.now()
      } else if (TUI_READY_RE.test(pane) && !hasTrust && !hasSandbox && !hasEscDismissable) {
        return
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 400))
    }
    throw new Error(`[codex] waitTuiReady timeout after ${timeoutMs}ms for ${handle.tmuxName}`)
  }

  async sendPrompt(handle: TmuxHandle, prompt: string): Promise<void> {
    if (handle.headless) {
      // A headless turn carries its prompt in argv. Follow-ups go through
      // `resume({useTmux: false, prompt})`; session-manager routes them
      // there, so reaching here is a caller bug, not a user action.
      throw new Error('Headless turns take their prompt in argv — use resume({ useTmux: false, prompt }) for a follow-up turn')
    }
    // Paste-buffer + wait-for-echo + Enter, then VERIFY submission and retry
    // Enter if codex TUI swallowed the keystroke.
    //
    // Race we fix: on a fresh spawn (or fresh cold-start after wake), the TUI
    // may print `Ask Codex to do anything` placeholder before it has fully
    // wired the input handler. Our paste echoes visibly in the input row
    // (tmux echoes the buffer directly to the pane), but the first Enter
    // hits the welcome/loading state and gets discarded. Result: prompt sits
    // in the input row forever, session gets marked `running`, no turn ever
    // starts. Manual Enter later processes it fine — proving the keystroke
    // was the swallowed one, not the paste.
    //
    // Detection: capture the pane after Enter. Find the last `›` row (the
    // input line). If it still contains our prompt marker, the Enter didn't
    // submit — retry. Successful submit moves the text above the input row
    // (into the transcript) and clears/replaces the input row with either
    // `Ask Codex to do anything` or a thinking indicator.
    //
    // Bracketed, so that Codex knows the line breaks for what they are. Without
    // the brackets it has to tell a paste from typing by its speed, and takes
    // each Enter for a submit when it gets that wrong.
    await tmux.pasteText(handle.tmuxName, prompt)

    // The input row shows the first line, or a placeholder for a long paste.
    const marker = prompt.trim().split(/\r?\n/)[0]!.slice(0, 40).trimEnd()
    const echoDeadline = Date.now() + 3_000
    while (Date.now() < echoDeadline) {
      const pane = await tmux.capturePane(handle.tmuxName)
      if (promptStillInInputRow(pane, marker)) break
      await new Promise((r) => setTimeout(r, 100))
    }
    await new Promise((r) => setTimeout(r, 250))

    const MAX_ENTER_ATTEMPTS = 3
    for (let attempt = 1; attempt <= MAX_ENTER_ATTEMPTS; attempt++) {
      await tmux.sendKeys(handle.tmuxName, 'Enter')
      await new Promise((r) => setTimeout(r, 800))
      const pane = await tmux.capturePane(handle.tmuxName)
      if (!promptStillInInputRow(pane, marker)) return
    }
    console.warn(`[codex] sendPrompt: prompt still in input row after ${MAX_ENTER_ATTEMPTS} Enter attempts on ${handle.tmuxName}`)
  }

  async kill(handle: TmuxHandle): Promise<void> {
    if (handle.headless) {
      const entry = this.headless.get(handle.tmuxName)
      if (entry) {
        entry.proc.kill('SIGTERM')
        this.headless.delete(handle.tmuxName)
      }
      return
    }
    await tmux.killSession(handle.tmuxName)
  }
}

/** True when the codex TUI still shows the pasted prompt in its input row
 *  (the last `›`-prefixed line). Used to detect a swallowed Enter after
 *  sendPrompt — see the retry loop in CodexAdapter.sendPrompt. */
function promptStillInInputRow(pane: string, marker: string): boolean {
  if (!marker) return false
  const lines = pane.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    const trimmed = line.trimStart()
    if (trimmed.startsWith('›')) {
      return trimmed.includes(marker) || /^›\s*\[Pasted Content \d+ chars\]/.test(trimmed)
    }
  }
  return false
}
