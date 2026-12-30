import { execFile as execFileCb } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { writeJson, readJson, readJsonlFrom, listDir } from '@agent-hq-orchestron/file-store'
import type { AgentType, SessionMetadata, SessionStatus, SpawnConfig, ResumeConfig, TmuxHandle, HeadlessResult, RemoteStatus } from '@agent-hq-orchestron/shared'
import {
  resolveUseTmux,
  applyHeadlessSwitch,
  HEADLESS_COERCED_REASON,
  parseHeadlessResultDocument,
  DEFAULT_HEADLESS_STRUCTURED_OUTPUT,
  ORCHESTRON_RESULT_SCHEMA_FILENAME,
  ORCHESTRON_RESULT_SCHEMA_JSON,
  textAsksQuestion,
  isCoercedInquiry,
  buildSessionName,
  isSessionId,
  sessionNameKey,
  sessionNameLookupKeys,
} from '@agent-hq-orchestron/shared'
import { SessionNameInvalidError, SessionNameLedger, SessionNameTakenError } from './session-names.js'
import { TurnTracker, promptOf } from './turn-tracker.js'
import { claudeCommands, listProcesses, unknownDescendants } from './background-commands.js'
import { RemoteControlError, RemoteControlLauncher, wantedRemote, type RemoteControlConfig, type RemoteEvent } from './remote-control.js'
import type { AdapterRegistry } from '../adapters/registry.js'
import { TranscriptTailer } from '../streaming/transcript-tailer.js'

const execFile = promisify(execFileCb)

/** Poll SQLite thread_history for a new thread_id written after afterMs. */
async function captureCodexThreadId(codexHome: string | undefined, afterMs: number, timeoutMs = 20_000): Promise<string> {
  const base = codexHome && codexHome !== '~'
    ? (codexHome.startsWith('~/') ? path.join(os.homedir(), codexHome.slice(2)) : codexHome)
    : path.join(os.homedir(), '.codex')
  const dbPath = path.join(base, 'thread_history_1.sqlite')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      db.pragma('journal_mode = WAL')
      const row = db.prepare(
        'SELECT thread_id FROM thread_items WHERE created_at_ms > ? ORDER BY created_at_ms DESC LIMIT 1'
      ).get(afterMs) as { thread_id: string } | undefined
      db.close()
      if (row?.thread_id) return row.thread_id
    } catch { /* DB not yet created — keep polling */ }
    await new Promise((r) => setTimeout(r, 400))
  }
  return ''
}

/** Rebuild an adapter handle from a persisted session record.
 *
 *  `headless` MUST be derived through resolveUseTmux: records written before
 *  the toggle existed have no `useTmux` field, and they are all tmux
 *  sessions. Getting it wrong here sends a tmux kill at a headless handle
 *  (or vice versa) and the process is never reaped. */
function handleFor(session: SessionMetadata): TmuxHandle {
  return {
    tmuxName: session.tmuxName,
    claudeUuid: session.claudeSessionUuid,
    jsonlPath: session.jsonlPath,
    headless: !resolveUseTmux(session.useTmux),
  }
}

type LaunchRecord = Pick<SessionMetadata, 'id' | 'name' | 'remoteControl'>

/** States a live agent rests in between turns. */
const REST_STATES: SessionStatus[] = ['idle', 'needs_input']

/** A session id or name that leads nowhere. */
export class SessionRefError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionRefError'
  }
}

/** How long an answer about the connection is good for, and how long to leave
 *  a session alone that gave none. */
const REMOTE_REPORT_TTL_MS = 30_000
const REMOTE_SILENCE_TTL_MS = 10_000
/** Pauses before each look for a dialog that a command may have opened. */
const DIALOG_LOOKS_MS = [500, 1_000, 1_500, 2_000, 3_000]
/** How often to look whether someone closed it. */
const DIALOG_CLOSED_POLL_MS = 2_000
/** How long the transcript may be silent when a queued prompt is to run next,
 *  before we look whether that is still so. */
const QUEUE_SILENCE_MS = 3_000

/** What a turn watcher goes by: where in the transcript it began and what was
 *  going on there, what is going on now, and a way to have it look again. */
interface TurnWatch {
  from: number
  start: TurnTracker
  now: TurnTracker
  /** `last`: the turn is said to be over, by the agent when it was cut short or
   *  by the transcript, and these were its last words. */
  look: (last?: string) => void
}

function transcriptSize(jsonlPath: string): number {
  try {
    return fs.statSync(jsonlPath).size
  } catch {
    return 0 // not written yet
  }
}

/** Rename asked for before the session has its first prompt. */
export class SessionStartingError extends Error {
  constructor() {
    super('Cannot rename session while it is still starting. Try again in a moment.')
    this.name = 'SessionStartingError'
  }
}

export class PoolFullError extends Error {
  constructor(max: number) {
    super(`Session pool is full (max ${max} concurrent sessions)`)
    this.name = 'PoolFullError'
  }
}

export class InvalidTransitionError extends Error {
  constructor(from: SessionStatus, to: SessionStatus) {
    super(`Invalid state transition: ${from} → ${to}`)
    this.name = 'InvalidTransitionError'
  }
}

// Legal transitions — tycho-inspired lifecycle
const ALLOWED_TRANSITIONS: Record<SessionStatus, SessionStatus[]> = {
  // 'running' direct from 'spawning' is the headless path: the child process
  // starts the turn the moment it launches (prompt is in argv), so there is
  // no 'waiting' phase — nothing to wait for and no prompt left to paste.
  // 'idle' direct from 'spawning' is the headless revival path: reopening a
  // terminal session INTO headless mode runs no child at all — it just makes
  // the record live again, ready for the next `-p --resume` turn. There is
  // no turn to pass through 'running' for, and claiming one would put a
  // phantom turn in the session's history.
  spawning: ['waiting', 'running', 'idle', 'failed', 'killed'],
  waiting: ['running', 'killed'],
  // 'running' → 'failed' is likewise headless: a non-zero exit is a real
  // failure with no idle state in between. Harmless for tmux, which simply
  // never takes it.
  running: ['running', 'idle', 'busy', 'needs_input', 'succeeded', 'failed', 'killed'],
  // 'idle' → 'busy' when Claude has gone on by itself, as it does once a
  // background command is done, and left another one running.
  idle: ['running', 'busy', 'needs_input', 'sleeping', 'succeeded', 'killed'],
  busy: ['running', 'idle', 'sleeping', 'succeeded', 'killed'],
  needs_input: ['running', 'idle', 'sleeping', 'succeeded', 'killed'],
  // Two wake-ups, one per mode. A tmux session wakes through 'spawning'
  // because waking it really does cold-start a process. A headless session's
  // sleep is symbolic — nothing was released, so there is nothing to start —
  // and it wakes straight back to 'idle', which is where its next
  // `-p --resume` turn begins. Going through 'spawning' there would claim a
  // spawn that never happens and put a phantom entry in the session history.
  sleeping: ['spawning', 'idle', 'succeeded', 'killed'],   // wake → spawning (tmux) / idle (headless); archive → succeeded; kill remains legal
  // Terminal states allow → 'spawning' for in-place respawn (fresh Claude
  // conversation using the same orchestron session id). No other exits.
  succeeded: ['spawning'],
  failed: ['spawning'],
  killed: ['spawning'],
}

/** States where nothing is executing, so `idleSince` starts ticking. */
const IDLE_STATES: SessionStatus[] = ['idle', 'needs_input']

/** States where a turn has ended but background processes are still running. */
const BUSY_STATES: SessionStatus[] = ['busy']

/**
 * The subset of those the idle sweeper may warm-shut-down.
 *
 * `needs_input` is idle in the bookkeeping sense — no child is working — but
 * it is not idle in the sense the sweeper cares about: the session is blocked
 * on a person, and it is holding a `pendingInquiry` that person still has to
 * answer. Sweeping it (E2E smoke finding F5) put a "Sleeping" pill above a
 * live "Agent needs input" form and dropped the session out of the
 * dashboard's needs-input stat, which read 0 while two sessions were in fact
 * waiting on an answer.
 *
 * The cost of exempting it is that a session nobody answers never ages out.
 * For headless that is free — its sleep is symbolic and releases nothing. For
 * tmux it holds a window open, which is the deliberate trade: the UI is
 * asking the user for something, so the window is what the answer goes into,
 * and the pending question is a far better prompt to act than a sleep the
 * user has to undo with a Reopen. An explicit kill or archive still applies
 * at any time, and `needs_input → sleeping` remains a legal transition for a
 * caller that means it.
 */
const SWEEPABLE_IDLE_STATES: SessionStatus[] = ['idle']

// `textAsksQuestion` and its phrase list moved to
// `@agent-hq-orchestron/shared` (inquiry-intent.ts): the headless
// coerced-inquiry classifier needs the same heuristic, and two copies of it
// would drift apart in exactly the place where both decide `needs_input`.
/** Drop a model when it looks like it belongs to a different harness — e.g.
 *  a project's defaultModel `claude-sonnet-5` accidentally passed to a codex
 *  spawn. Adapter's own default is safer than a rejection at spawn time. */
function filterModelForHarness(model: string | undefined, agentType: import('@agent-hq-orchestron/shared').AgentType): string | undefined {
  if (!model) return undefined
  const isClaudeModel = /^claude[-_]/i.test(model)
  const isGptModel = /^gpt[-_]/i.test(model)
  const isCodexAstra = /^(codex|astra)/i.test(model)
  if (agentType === 'claude' && (isGptModel || isCodexAstra)) return undefined
  if (agentType === 'codex' && isClaudeModel) return undefined
  return model
}


/** Scan /proc for a running claude / codex process that has the given
 *  harness session id somewhere in its argv (i.e. an active `--resume <uuid>`,
 *  `--session-id <uuid>`, or `codex resume <uuid>` invocation). Returns the
 *  first match found so adopt() can refuse to spawn a second tmux against
 *  the same JSONL/rollout — a second writer races the first and corrupts
 *  the transcript.
 *
 *  Linux-only via /proc (matches the rest of the orchestron deploy target).
 *  Errors reading individual /proc/<pid>/cmdline entries are swallowed so a
 *  short-lived process disappearing mid-scan doesn't abort the whole check.
 */
async function findLiveHarnessProcess(harnessSessionId: string): Promise<{ pid: number; cmd: string } | null> {
  const { readdir, readFile } = await import('node:fs/promises')
  let pids: string[]
  try {
    pids = (await readdir('/proc')).filter((n) => /^\d+$/.test(n))
  } catch { return null }
  for (const pid of pids) {
    let raw: string
    try {
      raw = await readFile(`/proc/${pid}/cmdline`, 'utf8')
    } catch { continue }
    if (!raw.includes(harnessSessionId)) continue
    // cmdline is NUL-separated. First arg is executable path (or basename).
    const argv = raw.split('\0').filter(Boolean)
    if (argv.length === 0) continue
    const bin = (argv[0] ?? '').split('/').pop() ?? ''
    // Match direct `claude`/`codex` invocations AND node-launched wrappers
    // (Claude CLI is a Node script — appears as `node .../claude.mjs`).
    const looksHarness =
      bin === 'claude' || bin === 'codex' ||
      argv.some((a) => /(?:^|\/)(claude|codex)(?:\.mjs|\.js)?$/i.test(a))
    if (!looksHarness) continue
    return { pid: Number.parseInt(pid, 10), cmd: argv.join(' ') }
  }
  return null
}

/** Read the first user-role message content from a Claude JSONL transcript
 *  file. Used by adopt() to populate initialPrompt so the dashboard has a
 *  meaningful title for an imported session. Returns null when the file
 *  has no user event yet (rare — usually the file exists only after the
 *  very first prompt is written). */
function readFirstUserPromptFromJsonl(jsonlPath: string): string | null {
  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const d = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } }
        if (d.type !== 'user' && d.message?.role !== 'user') continue
        const content = d.message?.content
        if (typeof content === 'string') return content.slice(0, 500)
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === 'object' && 'type' in block && (block as { type?: string }).type === 'text') {
              const text = (block as { text?: string }).text
              if (typeof text === 'string' && text.trim()) return text.slice(0, 500)
            }
          }
        }
      } catch { /* skip malformed line */ }
    }
  } catch { /* file unreadable */ }
  return null
}

/** Read the first real user message from codex thread_history_1.sqlite.
 *  Used when a codex session is TUI-only (no rollout jsonl on disk).
 *  item_type='userMessage' rows carry `{content: [{type:'text', text:'...'}]}`.
 *  Returns null if no userMessage found. */
function readFirstUserPromptFromCodexSqlite(dbPath: string, threadId: string): string | null {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const row = db.prepare(
      `SELECT item_json FROM thread_items WHERE thread_id = ? AND item_type = 'userMessage' ORDER BY rowid ASC LIMIT 1`,
    ).get(threadId) as { item_json?: string } | undefined
    db.close()
    if (!row?.item_json) return null
    const parsed = JSON.parse(row.item_json) as { content?: Array<{ type?: string; text?: string }> }
    for (const block of parsed.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        return block.text.slice(0, 500)
      }
    }
  } catch { /* SQLite unreadable / thread absent */ }
  return null
}

/** Same as readFirstUserPromptFromJsonl but for codex rollout jsonl, which
 *  has a totally different schema: top-level {type: 'response_item', payload:
 *  {type: 'message', role: 'user'|'developer'|'assistant', content: [{type:
 *  'input_text', text: '...'}]}}. The FIRST user-role message is always the
 *  CLI-injected <environment_context> block (and other wrapper roles emit
 *  <skills_instructions>, <user_instructions>) — those need to be skipped
 *  so the returned string is what the human actually typed first. */
function readFirstUserPromptFromCodexRollout(jsonlPath: string): string | null {
  const WRAPPER_TAGS = ['environment_context', 'skills_instructions', 'user_instructions']
  const looksInjectedWrapper = (t: string): boolean => {
    const trimmed = t.trim()
    if (!trimmed.startsWith('<')) return false
    return WRAPPER_TAGS.some((tag) => trimmed.includes(`</${tag}>`) || trimmed.startsWith(`<${tag}>`) || trimmed.startsWith(`<${tag}`))
  }
  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const d = JSON.parse(line) as { type?: string; payload?: { type?: string; role?: string; content?: unknown } }
        if (d.type !== 'response_item') continue
        const p = d.payload
        if (!p || p.type !== 'message' || p.role !== 'user') continue
        const content = p.content
        if (!Array.isArray(content)) continue
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          const b = block as { type?: string; text?: string }
          // Codex uses type: 'input_text' for user-typed content
          if ((b.type === 'input_text' || b.type === 'text') && typeof b.text === 'string') {
            const t = b.text.trim()
            if (!t) continue
            if (looksInjectedWrapper(t)) continue
            return t.slice(0, 500)
          }
        }
      } catch { /* skip malformed line */ }
    }
  } catch { /* file unreadable */ }
  return null
}

const MODAL_FOOTER_RE = /(↑\/↓|▲\/▼)\s+to\s+navigate/
const MODAL_SELECT_RE = /Enter\s+to\s+select/
// Numbered option lines in the modal: "❯ 1. Yes", "  2. No", …
// Leading char varies (❯ / ● / space). We accept any single non-digit char.
const OPTION_LINE_RE = /^\s*(?:[❯●▶>▷◈]?\s*)?(\d+)\.\s+(.+?)\s*$/
// Modal top marker — the checkbox header line above the title.
const MODAL_HEADER_RE = /^\s*☐\s+(.+?)\s*$/
/** The solid rule Claude draws to close off the conversation above a modal.
 *  Load-bearing as a *boundary*: the native band walk stops here. */
const SEPARATOR_RE = /^[─━=—-]{3,}$/

/**
 * The dashed rule Claude draws *inside* a modal, fencing a file-content
 * preview above and below (`╌╌╌` in NF22's capture).
 *
 * Kept apart from SEPARATOR_RE on purpose. Folding the dashed glyphs into
 * that regex is the obvious move and it is wrong: the two rules mean opposite
 * things to the upward band walk. A solid rule is the modal's top edge and
 * must stop the scan; a dashed rule sits between the title and the preview
 * and must be stepped over. Merging them truncated the band at the first
 * fence and left the Write modal titled `Tool approval` with no detail —
 * detected, but with nothing on it for an operator to approve.
 */
const MODAL_INNER_RULE_RE = /^[\u254C\u254D\u2504\u2505\u2508\u2509]{3,}$/

/**
 * The one question line every Claude Code permission modal asks — whatever
 * family drew it.
 *
 * NF22: this used to be two regexes that were supposed to cover the same
 * family and drifted apart. `MCP_MODAL_QUESTION_RE` (the *gate*, deciding
 * whether a pane is a modal at all) knew only `Do you want to proceed?`;
 * `PERMISSION_HINT_RE` (the *classifier*, deciding `permission` vs
 * `question`) knew that plus `Do you want to allow`. Neither knew the
 * file-approval wording, so a `Write` approval was not misclassified — it was
 * never detected, and the session parked `running` with `pendingPrompt: null`
 * for the life of the modal. Gate and classifier are now literally the same
 * pattern so they cannot drift again.
 *
 * The verbs are taken from captured panes only:
 *   - `Do you want to proceed?`            — Bash/WebFetch (batch-10 capture)
 *   - `Do you want to create b11.txt?`     — Write        (batch-11 capture)
 * `allow`, `edit`, `modify` and `delete` are included as the rest of the
 * imperative family Claude uses for tool approvals. `make` is deliberately
 * NOT here: the only string containing it (`Do you want to make this edit?`)
 * lives in a *reconstructed* fixture, and widening a regex to match wording
 * this repo invented is the mistake batch-11 refused to make. See
 * `tests/fixtures/panes/README.md`.
 */
const PERMISSION_QUESTION_RE =
  /Do\s+you\s+want\s+to\s+(?:proceed|allow|create|edit|modify|delete)\b/i

/** Alias kept for the classifier's reading site. Same object, by design. */
const PERMISSION_HINT_RE = PERMISSION_QUESTION_RE

/** Lines that belong to the conversation above the modal, not to the modal.
 *  Terminates the upward title scan when Claude drew no separator rule. */
const TRANSCRIPT_GLYPH_RE = /^[\u258E\u25CF\u23BF\u276F\u273B]/
/** How far above the question to look for a title when there is no separator.
 *  Bounded so a long transcript cannot leak into the modal's title. */
const NATIVE_MODAL_BAND_LOOKBACK = 12

/**
 * The **native** tool-approval modal, as Claude Code 2.1.268 draws it.
 *
 * NF20: a tmux session blocked on a Bash-permission prompt stayed `running`
 * with `pendingPrompt: null` for the life of the modal — no `needs_input`, no
 * approval banner, and `session answer --choice` refusing because nothing was
 * on the record. Neither existing parser matches this pane:
 *
 *     ────────────────────────────────────   <- separator (top boundary)
 *      Bash command                          <- title
 *
 *        ls /tmp/orchestron-e2e .            <- detail
 *        List contents of /tmp/orchestron-e2e and current directory
 *
 *      Do you want to proceed?
 *      \u276F 1. Yes
 *        2. Yes, allow reading from /tmp/orchestron-e2e from this project
 *        3. No
 *
 *      Esc to cancel \u00B7 Tab to amend          <- footer
 *
 * `parseSelectorModal` bails at its first gate — there is no `\u2610` header and the
 * footer says "Esc to cancel \u00B7 Tab to amend", not "\u2191/\u2193 to navigate" /
 * "Enter to select". `parseMcpToolModal` bails on its MCP-only
 * `About the <server> \u2014 <Tool> Tool:` header. So the modal family that gates
 * every Bash approval was the one family nothing read.
 *
 * Gated on the two markers it does share with the MCP shape — the proceed
 * question and the "Esc to cancel" footer — plus **at least one numbered
 * option between them**, which is what separates a modal from prose that
 * happens to contain those words. Runs last, so the two more specific parsers
 * keep the panes they already match.
 *
 * Pinned by a saved pane fixture (`tests/fixtures/`) rather than a hand-typed
 * string, so the next harness bump fails a test instead of a sweep — this is
 * the same version-drift class as the TUI ready-detection fragility.
 */
export function parseNativeToolModal(pane: string): import('@agent-hq-orchestron/shared').PendingPrompt | null {
  if (!MCP_MODAL_QUESTION_RE.test(pane) || !MCP_MODAL_FOOTER_RE.test(pane)) return null
  const lines = pane.split(/\r?\n/)
  const questionIdx = lines.findIndex((l) => MCP_MODAL_QUESTION_RE.test(l))
  const footerIdx = lines.findIndex((l) => MCP_MODAL_FOOTER_RE.test(l))
  if (questionIdx === -1 || footerIdx === -1 || questionIdx >= footerIdx) return null

  // Options, with the wrapped ones put back together. NF22's capture is the
  // first pane in the fixtures whose option 2 is too long for the pane and
  // runs onto a second line:
  //
  //     2. Yes, and switch to accept edits (auto-approve file edits and common file
  //        commands) for this session (shift+tab)
  //
  // Taking only the matched line truncates the label mid-sentence. `--choice`
  // still works (it indexes, it does not match text), so this is cosmetic —
  // but the label is what an operator reads before approving, and half a
  // sentence ending in `and common file` is a poor basis for that decision.
  // A continuation is an indented, non-empty line that is not itself an
  // option and not a rule, once at least one option is open.
  const options: string[] = []
  for (let i = questionIdx + 1; i < footerIdx; i++) {
    const raw = lines[i] ?? ''
    const m = raw.match(OPTION_LINE_RE)
    if (m) {
      const num = Number.parseInt(m[1] ?? '0', 10)
      const label = (m[2] ?? '').trim()
      if (num > 0 && label) options.push(label)
      continue
    }
    const trimmed = raw.trim()
    if (options.length === 0 || !trimmed) continue
    if (SEPARATOR_RE.test(trimmed) || MODAL_INNER_RULE_RE.test(trimmed)) continue
    if (!/^\s/.test(raw)) continue
    options[options.length - 1] += ` ${trimmed}`
  }
  if (options.length === 0) return null

  // Title + detail band: walk UP from the question and stop at the first thing
  // that belongs to the conversation rather than the modal — the rule Claude
  // draws above it, a transcript glyph, or the lookback bound. Scanning
  // downward from a fixed offset instead was wrong in the case that matters:
  // with the rule absent, a 12-line window reaches past the transcript and
  // titles the prompt `+1 more · /status`. Stopping on first sight of the
  // conversation needs no window at all when the rule is there, and degrades
  // to the nearest transcript line when it is not.
  const floor = Math.max(0, questionIdx - NATIVE_MODAL_BAND_LOOKBACK)
  const band: string[] = []
  for (let i = questionIdx - 1; i >= floor; i--) {
    const line = (lines[i] ?? '').trim()
    if (SEPARATOR_RE.test(line)) break
    if (TRANSCRIPT_GLYPH_RE.test(line)) break
    if (!line || MODAL_INNER_RULE_RE.test(line)) continue
    band.unshift(line)
  }

  const title = band[0] ?? 'Tool approval'
  const detail = band.length > 1 ? band.slice(1).join('\n') : undefined
  return { kind: 'permission', title, detail, options, capturedAt: new Date().toISOString() }
}

/** Parse a captured tmux pane into a PendingPrompt when the Claude selector
 *  modal (AskUserQuestion or permission approval) is currently displayed.
 *  Returns null when no modal is present.
 *
 *  Modal structure (both AskUserQuestion and permission approval):
 *    ☐ <header>          <- top boundary
 *
 *    <title (may end with ?)>
 *    [<detail lines>]    <- e.g. Bash command being approved
 *
 *    ❯ 1. <option>
 *         <description>  <- optional indented continuation
 *      2. <option>
 *      ...
 *      N. Type something.
 *    ─────               <- Claude splits built-in extras below a separator
 *      N+1. Chat about this
 *
 *    Enter to select · ↑/↓ to navigate · Esc to cancel   <- footer
 */
/** MCP tool-approval modal has a different shape than the native
 *  Claude tool-approval modal — no ☐ header, no "↑/↓ to navigate" /
 *  "Enter to select" footer. Instead:
 *
 *      About the <server> — <ToolName> Tool:
 *      │ description lines... │
 *      (ctrl+o to expand description)
 *
 *       Do you want to proceed?
 *       ❯ 1. Yes
 *         2. No
 *
 *       Esc to cancel · Tab to amend
 *
 *  Detected by "Do you want to proceed?" + "Esc to cancel" + a MCP
 *  header line. Options parsed with the same OPTION_LINE_RE (❯ 1. Yes /
 *  2. No matches). Kicks in on top of the native selector detector
 *  below so both modal families surface as PendingPromptBanner. */
const MCP_MODAL_HEADER_RE = /^\s*About\s+the\s+(\S+)\s+[—–-]\s+(.+?)\s+Tool:\s*$/i
/** Alias kept for the gate's reading sites. Same object, by design — see
 *  PERMISSION_QUESTION_RE for why these two must never diverge again. */
const MCP_MODAL_QUESTION_RE = PERMISSION_QUESTION_RE
const MCP_MODAL_FOOTER_RE = /Esc\s+to\s+cancel(?:.*Tab\s+to\s+amend)?/i

export function parseMcpToolModal(pane: string): import('@agent-hq-orchestron/shared').PendingPrompt | null {
  if (!MCP_MODAL_QUESTION_RE.test(pane) || !MCP_MODAL_FOOTER_RE.test(pane)) return null
  const lines = pane.split(/\r?\n/)
  const headerIdx = lines.findIndex((l) => MCP_MODAL_HEADER_RE.test(l))
  const questionIdx = lines.findIndex((l) => MCP_MODAL_QUESTION_RE.test(l))
  const footerIdx = lines.findIndex((l) => MCP_MODAL_FOOTER_RE.test(l))
  if (headerIdx === -1 || questionIdx === -1 || footerIdx === -1) return null
  if (headerIdx >= questionIdx || questionIdx >= footerIdx) return null

  const headerMatch = (lines[headerIdx] ?? '').match(MCP_MODAL_HEADER_RE)
  const server = headerMatch?.[1] ?? 'MCP'
  const tool = headerMatch?.[2]?.trim() ?? 'tool'

  const options: string[] = []
  for (let i = questionIdx + 1; i < footerIdx; i++) {
    const m = (lines[i] ?? '').match(OPTION_LINE_RE)
    if (m) {
      const num = Number.parseInt(m[1] ?? '0', 10)
      const label = (m[2] ?? '').trim()
      if (num > 0 && label) options.push(label)
    }
  }
  if (options.length === 0) return null

  // Description = lines between header and question with the │ box
  // prefix trimmed; skip separators and the "(ctrl+o to expand)" hint.
  const detailLines: string[] = []
  for (let i = headerIdx + 1; i < questionIdx; i++) {
    const line = (lines[i] ?? '').replace(/^\s*│\s?|\s*│\s*$/g, '').trim()
    if (!line || SEPARATOR_RE.test(line) || MODAL_INNER_RULE_RE.test(line)) continue
    if (/\(ctrl\+o\s+to\s+expand/i.test(line)) continue
    detailLines.push(line)
  }
  const detail = detailLines.join(' ')

  return {
    kind: 'permission',
    title: `${server} · ${tool}`,
    detail: detail || undefined,
    options,
    capturedAt: new Date().toISOString(),
  }
}

export function parseSelectorModal(pane: string): import('@agent-hq-orchestron/shared').PendingPrompt | null {
  if (!MODAL_FOOTER_RE.test(pane) || !MODAL_SELECT_RE.test(pane)) return null

  const lines = pane.split(/\r?\n/)
  const footerIdx = lines.findIndex((l) => MODAL_FOOTER_RE.test(l) && MODAL_SELECT_RE.test(l))
  if (footerIdx <= 0) return null

  // Top boundary: nearest ☐ header line above the footer.
  let topIdx = -1
  for (let i = footerIdx - 1; i >= 0; i--) {
    if (MODAL_HEADER_RE.test(lines[i] ?? '')) { topIdx = i; break }
  }
  if (topIdx === -1) return null

  // Collect all numbered options between top and footer. Separator lines,
  // empty lines, and description continuation lines are skipped WITHOUT
  // stopping the scan — Claude places "Chat about this" below a separator.
  const optionsByNum = new Map<number, string>()
  let firstOptionLineIdx = footerIdx
  for (let i = topIdx + 1; i < footerIdx; i++) {
    const line = lines[i] ?? ''
    const m = line.match(OPTION_LINE_RE)
    if (m) {
      const num = Number.parseInt(m[1] ?? '0', 10)
      const label = (m[2] ?? '').trim()
      if (num > 0 && label) {
        optionsByNum.set(num, label)
        if (i < firstOptionLineIdx) firstOptionLineIdx = i
      }
    }
  }
  if (optionsByNum.size === 0) return null
  const nums = [...optionsByNum.keys()].sort((a, b) => a - b)
  const options = nums.map((n) => optionsByNum.get(n) ?? '')

  // Title + detail live between the ☐ header and the first option line.
  // Skip empty and separator lines; the LAST non-blank/non-separator line
  // in that band is the title (often ending with `?`); everything above it
  // (up to the header) is optional detail (e.g. the Bash command).
  const titleBandRaw: string[] = []
  for (let i = topIdx + 1; i < firstOptionLineIdx; i++) {
    const line = (lines[i] ?? '').trim()
    if (!line || SEPARATOR_RE.test(line)) continue
    titleBandRaw.push(line)
  }
  let title = ''
  let detail: string | undefined
  if (titleBandRaw.length > 0) {
    title = titleBandRaw[titleBandRaw.length - 1] ?? ''
    if (titleBandRaw.length > 1) {
      detail = titleBandRaw.slice(0, -1).join('\n')
    }
  }
  if (!title) {
    // Fallback to the ☐ header text itself.
    const headerMatch = (lines[topIdx] ?? '').match(MODAL_HEADER_RE)
    title = headerMatch?.[1]?.trim() ?? 'Selector modal'
  }

  const kind: 'permission' | 'question' = PERMISSION_HINT_RE.test(pane) ? 'permission' : 'question'
  return { kind, title, detail, options, capturedAt: new Date().toISOString() }
}

export interface SessionManagerConfig {
  dataDir: string
  maxConcurrent: number
  /** Milliseconds a session may stay idle/needs_input before its tmux is
   *  released (session goes to 'sleeping'). 0 disables the sweeper. */
  idleTimeoutMs?: number
  /** How often (ms) a busy session's process tree is polled to check whether
   *  all background tasks have finished. Default 60 000 (1 min). */
  busyPollMs?: number
  /** How long a process has to stay to count as a background command. Hooks
   *  and the status line come and go. Default 3 s. */
  busySettleMs?: number
  /** Maximum ms a session may remain in 'busy' state before it is force-
   *  transitioned to 'idle' (and then eligible for the normal idle sweeper).
   *  Guards against permanently-stuck busy sessions. Default 24 h. */
  busyMaxAgeMs?: number
  /** Absolute path to a shared Claude-memory directory. When set, every
   *  claude spawn/reopen/clone/respawn ensures the per-workspace
   *  `<configDir>/projects/<mangled-cwd>/memory/` is a symlink pointing at
   *  this dir — so all sessions across all workspaces share one memory
   *  pool. Real memory dirs found in the path get safety-renamed with a
   *  timestamp suffix so nothing is lost. Empty/unset disables the feature. */
  sharedMemoryDir?: string
  /** Absolute path to a directory holding the shared codex memories SQLite.
   *  When set, every codex spawn/reopen/clone/respawn ensures
   *  `<CODEX_HOME>/memories_1.sqlite` is a symlink pointing at
   *  `<sharedCodexMemoryDir>/memories_1.sqlite` — so codex sessions across
   *  every CODEX_HOME share one derived-memory pool. Only the memories DB
   *  is symlinked; thread_history / goals / queue stay per-CODEX_HOME so
   *  conversation state remains isolated per identity. Empty/unset
   *  disables the feature. */
  sharedCodexMemoryDir?: string
  /** When set, session-manager auto-writes a per-session MCP config that
   *  registers the orchestron MCP server and injects it into every spawn
   *  and reopen via `--mcp-config`. */
  mcpAutoInject?: {
    apiUrl: string
    token: string
    mcpServerPath: string   // absolute path to dist/mcp-server.js
  }
  /** Hand headless runs the structured-output schema that carries the
   *  `inquiry` field, so an agent with no TUI can still ask the user a
   *  question. Defaults to on; see `headlessStructuredOutput` in the server
   *  config for why an operator might turn it off. Ignored for tmux. */
  headlessStructuredOutput?: boolean
  /** Global headless kill switch, masking flavour. `false` coerces every
   *  headless spawn decision back to tmux at the boundary where argv is
   *  built — so a session record that still says `useTmux: false` runs in
   *  tmux on its next spawn without the record being rewritten behind the
   *  operator's back. Routes coerce too; this is the layer that catches
   *  spawn paths which never see a request body (respawn, wake-from-sleep,
   *  anything internal). Omitted means enabled, so existing callers and
   *  every unit test keep the pre-flag behaviour. */
  enableHeadlessMode?: boolean
  /** Set when `enableRemoteControl` is on. Without it every request for Remote
   *  Control is refused and no session is launched with it. */
  remoteControl?: RemoteControlConfig
  /** Prefix for session names — see `instanceLabel` in the server config. */
  instanceLabel?: string
}

export class SessionManager {
  private readonly dataDir: string
  private readonly sessionsDir: string
  private readonly maxConcurrent: number
  private readonly registry: AdapterRegistry
  private readonly mcpAutoInject: SessionManagerConfig['mcpAutoInject']
  private readonly idleTimeoutMs: number
  private readonly sharedMemoryDir: string
  private readonly sharedCodexMemoryDir: string
  private readonly headlessStructuredOutput: boolean
  private readonly headlessEnabled: boolean
  private readonly instanceLabel: string | undefined
  private readonly names: SessionNameLedger
  private readonly remoteLauncher: RemoteControlLauncher | null
  /** What each session's hooks last said about its connection: the remote
   *  session's id, null for none, undefined if they gave no answer. */
  private readonly remoteReports = new Map<string, { tmuxName: string; at: number; remoteSessionId: string | null | undefined }>()
  private readonly remoteQuestions = new Map<string, { answer: Promise<string | null | undefined>; settle: (id: string | null | undefined) => void }>()
  private readonly busyPollMs: number
  private readonly busySettleMs: number
  private readonly busyMaxAgeMs: number
  // Optional — needed only for the wake-up path (sleeping → spawning). Kept
  // optional so unit tests don't have to construct a ProjectRegistry.
  private projectResolver: ((projectId: string) => Promise<{ path: string; defaultModel?: string; defaultEffort?: import('@agent-hq-orchestron/shared').EffortLevel }>) | null = null
  // Watchers that flip running → awaiting_input on the next turn_duration event.
  // Keyed by session uuid; one active watcher per session at a time.
  private readonly turnWatchers = new Map<string, TranscriptTailer>()
  /** Where each of those began to read, to tell how far its turn has come. */
  private readonly turnWatches = new WeakMap<TranscriptTailer, TurnWatch>()
  // Per-session warm-shutdown timers armed when the session enters
  // idle/needs_input. Fires warmShutdown() at (idleSince + idleTimeoutMs).
  private readonly idleSweepers = new Map<string, NodeJS.Timeout>()
  // Per-session polling timers for busy state.
  private readonly busyPollers = new Map<string, NodeJS.Timeout>()
  /** Busy for longer than allowed, and `idle` for that reason. */
  private readonly busyCapped = new Set<string>()
  // Safety-net sweep interval — catches sessions whose per-session timer
  // was lost (e.g. server crash, dropped notification).
  /** Sessions whose in-flight headless turn was interrupted by the user.
   *  The SIGTERM shows up as a signal exit in finishHeadlessTurn, which would
   *  otherwise read as a failure; this marker says "that was deliberate, land
   *  on idle". Consumed exactly once by the turn that was interrupted. */
  private readonly headlessInterrupts = new Set<string>()

  private safetyNetSweep: NodeJS.Timeout | null = null
  private idlePaneSweep: ReturnType<typeof setInterval> | null = null
  // AskUserQuestion pane-scan sweep — catches modals that current Claude
  // buffers out of JSONL (writes flushed only when the turn ends).
  private askUserSweep: NodeJS.Timeout | null = null

  constructor(config: SessionManagerConfig, registry: AdapterRegistry) {
    this.dataDir = config.dataDir
    this.sessionsDir = path.join(config.dataDir, 'sessions')
    this.maxConcurrent = config.maxConcurrent
    this.registry = registry
    this.mcpAutoInject = config.mcpAutoInject
    // Default 15min. Explicit 0 in config disables the sweeper (opt-out).
    this.idleTimeoutMs = config.idleTimeoutMs ?? 15 * 60 * 1000
    this.busyPollMs = config.busyPollMs ?? 60_000
    this.busySettleMs = config.busySettleMs ?? 3_000
    this.busyMaxAgeMs = config.busyMaxAgeMs ?? 24 * 60 * 60 * 1000
    this.sharedMemoryDir = config.sharedMemoryDir ?? ''
    this.sharedCodexMemoryDir = config.sharedCodexMemoryDir ?? ''
    this.headlessStructuredOutput = config.headlessStructuredOutput ?? DEFAULT_HEADLESS_STRUCTURED_OUTPUT
    // Unset means enabled — see SessionManagerConfig.
    this.headlessEnabled = config.enableHeadlessMode ?? true
    this.instanceLabel = config.instanceLabel
    this.names = new SessionNameLedger(config.dataDir, () => this.list())
    this.remoteLauncher = config.remoteControl ? new RemoteControlLauncher(config.dataDir, config.remoteControl) : null
  }

  // ── Names ─────────────────────────────────────────────────────────

  /** Session id for an id or a name. Never matches part of a name: a prompt
   *  delivered to the wrong session is worse than a failed lookup. */
  async resolveRef(ref: string): Promise<string> {
    if (isSessionId(ref)) return ref
    for (const key of sessionNameLookupKeys(ref, this.instanceLabel)) {
      const entry = await this.names.find(key)
      if (!entry) continue
      const session = await readJson<SessionMetadata | null>(this.sessionPath(entry.sessionId), null)
      if (!session) throw new SessionRefError(`Session not found: "${entry.name}" was deleted`)
      if (!session.name || sessionNameKey(session.name) !== key) {
        throw new SessionRefError(`Session not found: "${entry.name}" is now called "${session.name ?? session.id}"`)
      }
      return session.id
    }
    throw new SessionRefError(`Session not found: ${ref}`)
  }

  /** The record as it is now, for launches that happen a while after it was
   *  first read. Empty if it was deleted in the meantime. */
  private async launchRecord(uuid: string): Promise<LaunchRecord> {
    return await readJson<SessionMetadata | null>(this.sessionPath(uuid), null) ?? { id: uuid }
  }

  /**
   * What every launch of an agent takes from its session record, whichever of
   * the spawn, wake, reopen, respawn, fork, adopt or retry paths does it. Kept
   * in one place so that no path can start a process without them.
   */
  private async launchFields(record: LaunchRecord): Promise<Pick<ResumeConfig, 'name' | 'remote'>> {
    const wanted = wantedRemote(record, this.remoteLauncher !== null)
    return {
      name: record.name,
      remote: wanted === 'on' ? await this.remoteLauncher!.on(record.id) : wanted && { mode: wanted },
    }
  }

  // ── Remote Control ────────────────────────────────────────────────

  /** Never swept to sleeping: asked for directly, or because a sleeping
   *  session cannot be reached over Remote Control. */
  private staysAwake(session: SessionMetadata): boolean {
    return !!session.keepAwake || wantedRemote(session, this.remoteLauncher !== null) === 'on'
  }

  private assertRemoteAllowed(session: Pick<SessionMetadata, 'agentType' | 'name' | 'useTmux' | 'metadata'>): void {
    if (!this.remoteLauncher) {
      throw new RemoteControlError('Remote Control is turned off on this Orchestron. Set "enableRemoteControl": true in its config.json and restart it.')
    }
    if (!this.registry.getOrThrow(session.agentType).remote) {
      throw new RemoteControlError(`Remote Control is not available for ${session.agentType} sessions`)
    }
    if (!session.name) throw new RemoteControlError('Remote Control needs a session name. Give it one with `session rename` first.')
    if (session.metadata['forkedFrom']) {
      throw new RemoteControlError('Remote Control is not available on a fork: it shares its Claude conversation with the original, and only one of them can be connected.')
    }
    if (!resolveUseTmux(session.useTmux)) {
      throw new RemoteControlError('Remote Control needs a terminal, and this session is headless. Archive it and reopen it in tmux.')
    }
  }

  /**
   * Flip a session's Remote Control switch.
   *
   * Claude takes the setting at launch, so a live session is relaunched on the
   * same conversation. That happens now if it is at rest and at the end of the
   * turn otherwise. A session that isn't running gets it when it is opened.
   */
  async setRemoteControl(uuid: string, on: boolean): Promise<SessionMetadata> {
    return this.withLock(`uuid:${uuid}`, async () => {
      const saved = await this.withLock(`state:${uuid}`, async () => {
        const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (!session) throw new Error(`Session not found: ${uuid}`)
        if (on) this.assertRemoteAllowed(session)
        // Turning off what was never on leaves the record as it was.
        if (!on && session.remoteControl === undefined) return session
        const next: SessionMetadata = { ...session, remoteControl: on, remoteSessionId: null }
        await writeJson(this.sessionPath(uuid), next)
        return next
      })
      this.rearmIdleTimers(saved)
      return await this.applyRemote(uuid) ?? saved
    })
  }

  /**
   * Open a session if need be, with Remote Control on.
   *
   * Refuses when someone switched it off: this is what another agent calls to
   * reach the session, and it must not undo that.
   */
  async connect(uuid: string): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)
    if (session.remoteControl === false) {
      throw new RemoteControlError('Remote Control was switched off for this session. Turn it on with `session metadata <name> --remote-control true`.')
    }
    const TERMINAL: SessionStatus[] = ['succeeded', 'killed', 'failed']
    if (TERMINAL.includes(session.status)) {
      // Reopened in a terminal whatever it ran in before; the switch is saved
      // against that, and only then is the process started.
      this.assertRemoteAllowed({ ...session, useTmux: true })
      const proj = await this.projectOf(session)
      await this.withLock(`state:${uuid}`, async () => {
        const fresh = await readJson<SessionMetadata>(this.sessionPath(uuid), session)
        await writeJson(this.sessionPath(uuid), { ...fresh, remoteControl: true, remoteSessionId: null })
      })
      return this.reopen(uuid, proj.path, session.configDir, proj.defaultModel, proj.defaultEffort, { useTmux: true })
    }
    if (session.remoteControl !== true) await this.setRemoteControl(uuid, true)
    else this.assertRemoteAllowed(session)
    return await this.relaunch(uuid, ['sleeping'])
      ?? await readJson<SessionMetadata>(this.sessionPath(uuid), session)
  }

  async remoteStatus(uuid: string): Promise<RemoteStatus> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)
    const on = wantedRemote(session, this.remoteLauncher !== null) === 'on'
    const status = (state: RemoteStatus['state']): RemoteStatus => ({
      remoteControl: on, state, remoteSessionId: state === 'connected' ? session.remoteSessionId ?? null : null,
    })
    const remote = this.registry.getOrThrow(session.agentType).remote
    if (!remote || !resolveUseTmux(session.useTmux)) return status('off')
    if (['succeeded', 'killed', 'failed', 'sleeping'].includes(session.status)) return status(on ? 'not-running' : 'off')
    if (session.status === 'spawning') return status(on ? 'starting' : 'off')
    if (remote.launchedOn(handleFor(session)) !== on) return status('pending')
    if (!on) return status('off')
    const shown = await remote.state(handleFor(session)).catch(() => 'unknown' as const)
    if (shown === 'failed' || shown === 'connecting') return status(shown)
    // Claude's footer has room for its indicator or not, depending on the
    // user's own status line. Its hooks always know.
    const id = await this.askRemote(session)
    return id ? { ...status('connected'), remoteSessionId: id } : status(shown)
  }

  /**
   * Have the session's own hooks say what it is connected as. Null when it
   * isn't, undefined when nothing answers: a Claude Code launched before this
   * existed, or a policy that turns hooks off.
   */
  private async askRemote(session: SessionMetadata): Promise<string | null | undefined> {
    const last = this.remoteReports.get(session.id)
    // "Not connected" is asked again every time, since it is what someone
    // waiting for a connection wants to see change.
    if (last && last.tmuxName === session.tmuxName && last.remoteSessionId !== null) {
      const ttl = last.remoteSessionId ? REMOTE_REPORT_TTL_MS : REMOTE_SILENCE_TTL_MS
      if (Date.now() - last.at < ttl) return last.remoteSessionId
    }
    let question = this.remoteQuestions.get(session.id)
    if (!question) {
      let settle!: (id: string | null | undefined) => void
      const answer = new Promise<string | null | undefined>((resolve) => { settle = resolve })
      question = { answer, settle }
      this.remoteQuestions.set(session.id, question)
      const giveUp = setTimeout(() => this.remoteReported(session, undefined), this.remoteLauncher!.answerMs)
      answer.finally(() => clearTimeout(giveUp))
      await this.remoteLauncher!.ask(session.id).catch(() => this.remoteReported(session, undefined))
    }
    return question.answer
  }

  private remoteReported(session: SessionMetadata, remoteSessionId: string | null | undefined): void {
    this.remoteReports.set(session.id, { tmuxName: session.tmuxName, at: Date.now(), remoteSessionId })
    this.remoteQuestions.get(session.id)?.settle(remoteSessionId)
    this.remoteQuestions.delete(session.id)
  }

  /**
   * A prompt reached the agent, its turn was cut short, or it was asked about
   * its connection. Reported by its hooks, and the only word there is of what
   * happens over Remote Control.
   */
  async remoteEvent(uuid: string, event: RemoteEvent, remoteSessionId: string | null): Promise<void> {
    const before = await this.withLock(`state:${uuid}`, async () => {
      const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (!session) throw new Error(`Session not found: ${uuid}`)
      if ((session.remoteSessionId ?? null) !== remoteSessionId) {
        await writeJson(this.sessionPath(uuid), { ...session, remoteSessionId })
      }
      return session
    })
    this.remoteReported(before, remoteSessionId)
    if (event === 'state') return
    // Does nothing unless the session still reads `running`.
    if (event === 'end') {
      // It doesn't say which turn. By now the next one in the queue may be on.
      const watcher = this.turnWatchers.get(uuid)
      const watch = watcher && this.turnWatches.get(watcher)
      return watch ? watch.look('') : this.reconcileTurnEnd(uuid, '')
    }
    // Already on its way: the prompt came through `sendInput`, which does this.
    if (!REST_STATES.includes(before.status) && !BUSY_STATES.includes(before.status)) return
    await this.transition(uuid, 'running')
    // `sendInput` may have got there first after all, and knows more.
    if (before.jsonlPath && !this.turnWatchers.has(uuid)) this.watchForTurnEnd(uuid, before.jsonlPath)
  }

  /** The running process was launched with the switch the other way. */
  private remoteOutOfStep(session: SessionMetadata): boolean {
    const remote = this.registry.getOrThrow(session.agentType).remote
    if (session.remoteControl === undefined || !remote || !resolveUseTmux(session.useTmux)) return false
    return remote.launchedOn(handleFor(session)) !== (wantedRemote(session, this.remoteLauncher !== null) === 'on')
  }

  /** Bring the running agent in line with the switch, if it can be done now.
   *  Null when there was nothing to do or it has to wait. */
  private async applyRemote(uuid: string): Promise<SessionMetadata | null> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session || session.pendingPrompt || !REST_STATES.includes(session.status) || !this.remoteOutOfStep(session)) return null
    const { remote } = this.registry.getOrThrow(session.agentType)
    if (!await remote!.atRest(handleFor(session)).catch(() => false)) return null
    return this.relaunch(uuid, REST_STATES)
  }

  /** Replace a session's process with a fresh one on the same conversation.
   *  Null when it is not in one of the `from` states. */
  private async relaunch(uuid: string, from: SessionStatus[]): Promise<SessionMetadata | null> {
    // Taken out of circulation first, so that a prompt sent meanwhile is
    // refused instead of being typed into a pane that is about to go.
    const session = await this.withLock(`state:${uuid}`, async () => {
      const fresh = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (!fresh || !from.includes(fresh.status) || !resolveUseTmux(fresh.useTmux)) return null
      await writeJson(this.sessionPath(uuid), {
        ...fresh, status: 'spawning', tmuxName: '', endedAt: null, idleSince: null, pendingPrompt: null,
      } satisfies SessionMetadata)
      return fresh
    })
    if (!session) return null
    this.clearIdleSweeper(uuid)
    const watcher = this.turnWatchers.get(uuid)
    if (watcher) { watcher.close(); this.turnWatchers.delete(uuid) }

    const adapter = this.registry.getOrThrow(session.agentType)
    try {
      if (session.status !== 'sleeping') await adapter.kill(handleFor(session)).catch(() => { /* already gone */ })
      const proj = await this.projectOf(session)
      await this.ensureMemorySymlink(session.agentType, session.configDir, proj.path)
      const resumeCtx = {
        claudeSessionUuid: session.claudeSessionUuid,
        workspace: proj.path,
        configDir: session.configDir,
        model: session.model ?? proj.defaultModel,
        effort: session.effort ?? proj.defaultEffort,
      }
      const handle = await adapter.resume(session.claudeSessionUuid, {
        ...await this.launchFields(await this.launchRecord(uuid)),
        workspace: resumeCtx.workspace,
        configDir: resumeCtx.configDir,
        model: resumeCtx.model,
        effort: resumeCtx.effort,
        mcpConfigPath: await this.ensureSessionMcpConfig(uuid, session.agentType),
      })
      const updated = await this.withLock(`state:${uuid}`, async () => {
        const fresh = await readJson<SessionMetadata>(this.sessionPath(uuid), session)
        const next: SessionMetadata = { ...fresh, tmuxName: handle.tmuxName, jsonlPath: handle.jsonlPath }
        await writeJson(this.sessionPath(uuid), next)
        return next
      })
      this.completeReopen(uuid, adapter, handle, resumeCtx).catch((err: unknown) => this.failLaunch(uuid, 'relaunch', err))
      return updated
    } catch (err) {
      await this.failLaunch(uuid, 'relaunch', err)
      throw err
    }
  }

  private async failLaunch(uuid: string, what: string, err: unknown): Promise<void> {
    const msg = (err as Error).message ?? String(err)
    console.error(`[session-manager] ${what} failed for ${uuid}: ${msg}`)
    try {
      await this.transition(uuid, 'failed').catch(() => {})
      const failed = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (failed) await writeJson(this.sessionPath(uuid), { ...failed, failureReason: msg })
    } catch { /* ignore */ }
  }

  private async projectOf(session: SessionMetadata) {
    if (!this.projectResolver) throw new Error('Cannot open session: project resolver not wired')
    return this.projectResolver(session.projectId)
  }

  private fullName(raw: string): string {
    const built = buildSessionName(raw, this.instanceLabel)
    if (!built.ok) throw new SessionNameInvalidError(built.error)
    return built.name
  }

  /** Throws unless `raw` could be given to a new session right now. For
   *  callers with work to do before the session exists; the claim that counts
   *  is still the one made when it is created. */
  async assertNameAvailable(raw: string): Promise<void> {
    const name = this.fullName(raw)
    const owner = await this.names.find(sessionNameKey(name))
    if (owner) throw new SessionNameTakenError(owner.name, owner.sessionId)
  }

  /** Claim `raw` for a session about to be created, and give it back if
   *  creating it fails. The claim comes first so that a clash is refused
   *  before any agent process has been started. */
  private async withNewName<T>(raw: string | undefined, sessionId: string, create: (name: string | undefined) => Promise<T>): Promise<T> {
    if (raw === undefined) return create(undefined)
    const name = this.fullName(raw)
    await this.names.claim(name, sessionId)
    try {
      return await create(name)
    } catch (err) {
      const exists = await readJson<SessionMetadata | null>(this.sessionPath(sessionId), null)
      if (!exists) await this.names.release(name, sessionId)
      throw err
    }
  }

  /** False only when an agent is running and did not take the name. */
  private async renameLive(session: SessionMetadata, name: string): Promise<boolean> {
    const OPEN: SessionStatus[] = ['idle', 'needs_input', 'running', 'busy']
    const live = resolveUseTmux(session.useTmux) && OPEN.includes(session.status)
    const adapter = this.registry.getOrThrow(session.agentType)
    if (!live || !adapter.rename) return true
    // A dialog is open in the pane: typing would answer it.
    if (session.pendingPrompt) return false
    return adapter.rename(handleFor(session), name).catch((err: unknown) => {
      console.warn(`[session-manager] live rename failed for ${session.id}: ${(err as Error).message}`)
      return false
    })
  }

  /**
   * Name a session, or change the name it has. The old name stays spent.
   *
   * A live agent is told right away, also while it works. When it can't be, the
   * result carries `renamePending` and the agent gets the name at its next
   * launch. That flag is for the caller only and is not stored.
   */
  async rename(uuid: string, raw: string): Promise<SessionMetadata & { renamePending?: true }> {
    return this.withLock(`uuid:${uuid}`, async () => {
      const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (!session) throw new Error(`Session not found: ${uuid}`)
      const name = this.fullName(raw)
      if (session.status === 'spawning' || session.status === 'waiting') throw new SessionStartingError()
      await this.names.claim(name, uuid)
      const updated = await this.withLock(`state:${uuid}`, async () => {
        const fresh = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (!fresh) throw new Error(`Session not found: ${uuid}`)
        const renamed: SessionMetadata = { ...fresh, name }
        await writeJson(this.sessionPath(uuid), renamed)
        return renamed
      })
      return await this.renameLive(updated, name) ? updated : { ...updated, renamePending: true }
    })
  }

  /**
   * Resolve the mode a spawn will actually run in, applying the global
   * headless switch on the way.
   *
   * Every spawn path funnels through here instead of calling resolveUseTmux
   * directly, so a path added later cannot forget the switch. Logs when it
   * overrides, because "I set useTmux:false and got a tmux" needs to be
   * answerable from the log alone.
   *
   * `context` names the caller (spawn / respawn / …) so the log line says
   * which lifecycle action was masked.
   */
  private resolveUseTmuxMasked(
    requested: boolean | undefined | null,
    context: string,
    sessionUuid?: string,
  ): boolean {
    const { useTmux, coerced } = applyHeadlessSwitch(requested ?? undefined, this.headlessEnabled)
    if (coerced) {
      console.info(
        `[session-manager] ${context}${sessionUuid ? ` ${sessionUuid.slice(0, 8)}` : ''}: ` +
        `coerced useTmux=false to true (${HEADLESS_COERCED_REASON})`,
      )
    }
    return useTmux
  }

  /**
   * Ensure the structured-output schema exists on disk and return its path,
   * or undefined when structured output is off or the session is tmux.
   *
   * Only Codex actually reads the file — its `--output-schema` flag takes a
   * path. Claude's `--json-schema` takes the document inline and errors on a
   * path, so the Claude adapter serialises the same shared constant itself
   * and treats a defined path purely as the "structured output is on" signal.
   * One schema, two delivery mechanisms, same split as mcpConfigPath vs
   * mcpConfigInline.
   *
   * Written once per API process rather than per session — the document is a
   * compile-time constant, so there is nothing per-session to vary.
   */
  private async ensureOutputSchemaPath(useTmux: boolean): Promise<string | undefined> {
    if (useTmux || !this.headlessStructuredOutput) return undefined
    const p = path.join(this.dataDir, ORCHESTRON_RESULT_SCHEMA_FILENAME)
    if (!this.outputSchemaWritten) {
      await fs.promises.mkdir(this.dataDir, { recursive: true })
      await fs.promises.writeFile(p, ORCHESTRON_RESULT_SCHEMA_JSON, 'utf8')
      this.outputSchemaWritten = true
    }
    return p
  }

  private outputSchemaWritten = false

  /**
   * Ensure `<configDir>/projects/<mangled-cwd>/memory/` is a symlink into
   * the shared Claude-memory pool. Claude CLI creates this dir as a real
   * directory the first time a workspace is used — we detect that and
   * convert it (safety-renaming the real dir with a timestamp).
   */
  private async ensureMemorySymlink(agentType: import('@agent-hq-orchestron/shared').AgentType, configDir: string | undefined, workspace: string): Promise<void> {
    if (agentType === 'codex') return this.ensureCodexMemorySymlink(configDir)
    if (agentType !== 'claude' || !this.sharedMemoryDir) return
    try {
      const fsp = await import('node:fs/promises')
      const p = await import('node:path')
      const os = await import('node:os')
      const expandHome = (x: string) => x.startsWith('~/') ? p.join(os.homedir(), x.slice(2)) : x === '~' ? os.homedir() : x
      const sharedTarget = expandHome(this.sharedMemoryDir)
      const baseDir = expandHome(configDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? p.join(os.homedir(), '.claude'))
      const mangled = expandHome(workspace).replace(/[/.]/g, '-')
      const memPath = p.join(baseDir, 'projects', mangled, 'memory')

      // Make sure the shared pool exists first.
      await fsp.mkdir(sharedTarget, { recursive: true, mode: 0o700 })
      // And the parent so we can create the symlink.
      await fsp.mkdir(p.dirname(memPath), { recursive: true, mode: 0o700 })

      let stat: import('node:fs').Stats | null = null
      try { stat = await fsp.lstat(memPath) } catch { stat = null }
      if (!stat) {
        await fsp.symlink(sharedTarget, memPath)
        return
      }
      if (stat.isSymbolicLink()) return   // already linked (to anything) — leave alone
      if (stat.isDirectory()) {
        // Real dir — safety-move + symlink. Never delete: files could be
        // hand-edited memory the user wants to merge into the pool later.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const bak = `${memPath}.bak-${stamp}`
        await fsp.rename(memPath, bak)
        console.warn(`[session-manager] moved real memory dir to ${bak} and symlinked ${memPath} → ${sharedTarget}`)
        await fsp.symlink(sharedTarget, memPath)
        return
      }
      console.warn(`[session-manager] unexpected fs type at ${memPath}; skipping shared-memory symlink`)
    } catch (err) {
      // Never let this block a spawn — memory-symlink is a convenience, not a hard dep.
      console.warn(`[session-manager] ensureMemorySymlink failed: ${(err as Error).message}`)
    }
  }

  /**
   * Ensure <CODEX_HOME>/memories_1.sqlite is a symlink into the shared
   * codex-memory pool. Codex writes its curated cross-thread memory pool
   * to this single SQLite file; symlinking to a shared location lets
   * multiple CODEX_HOME identities (different profiles) contribute to one
   * pool of learned patterns. Auto-generated -wal / -shm sidecars live in
   * the same directory as the symlinked DB file — SQLite handles the
   * concurrent-writer serialization via WAL locks.
   *
   * Deliberately does NOT symlink thread_history / goals / queue — those
   * carry conversation content that should stay isolated per identity.
   */
  private async ensureCodexMemorySymlink(configDir: string | undefined): Promise<void> {
    if (!this.sharedCodexMemoryDir) return
    try {
      const fsp = await import('node:fs/promises')
      const p = await import('node:path')
      const os = await import('node:os')
      const expandHome = (x: string) => x.startsWith('~/') ? p.join(os.homedir(), x.slice(2)) : x === '~' ? os.homedir() : x
      const sharedDir = expandHome(this.sharedCodexMemoryDir)
      const codexHome = expandHome(configDir ?? process.env['CODEX_HOME'] ?? p.join(os.homedir(), '.codex'))

      const sharedDbPath = p.join(sharedDir, 'memories_1.sqlite')
      const localDbPath = p.join(codexHome, 'memories_1.sqlite')

      // Ensure both directories exist so symlink() can succeed.
      await fsp.mkdir(sharedDir, { recursive: true, mode: 0o700 })
      await fsp.mkdir(codexHome, { recursive: true, mode: 0o700 })

      let stat: import('node:fs').Stats | null = null
      try { stat = await fsp.lstat(localDbPath) } catch { stat = null }
      if (!stat) {
        // Sqlite file doesn't exist yet — create the symlink; SQLite will
        // materialize the DB (and WAL sidecars) at the shared location on
        // first codex write.
        await fsp.symlink(sharedDbPath, localDbPath)
        return
      }
      if (stat.isSymbolicLink()) return   // already linked
      if (stat.isFile()) {
        // Real DB file. Safety-move to bak (never delete — codex's own
        // derived memories from this identity), then symlink. WAL sidecars
        // stay behind and become stale; codex re-creates them at shared
        // location on next write.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const bak = `${localDbPath}.bak-${stamp}`
        await fsp.rename(localDbPath, bak)
        console.warn(`[session-manager] moved codex memories DB to ${bak} and symlinked ${localDbPath} → ${sharedDbPath}`)
        await fsp.symlink(sharedDbPath, localDbPath)
        return
      }
      console.warn(`[session-manager] unexpected fs type at ${localDbPath}; skipping codex-memory symlink`)
    } catch (err) {
      // Convenience feature — never block spawn.
      console.warn(`[session-manager] ensureCodexMemorySymlink failed: ${(err as Error).message}`)
    }
  }

  /** Wire in a project lookup for the wake-up flow. Called from server boot. */
  setProjectResolver(resolver: NonNullable<SessionManager['projectResolver']>): void {
    this.projectResolver = resolver
  }

  private mcpConfigPath(sessionId: string): string {
    return path.join(this.dataDir, 'mcp-configs', `${sessionId}.json`)
  }

  /** Build inline MCP config args for Codex (`-c mcp_servers.NAME.*=VALUE`).
   *  Codex accepts TOML-typed config overrides via `-c KEY=VALUE`. Strings
   *  need TOML quoting; arrays use TOML array syntax. Kept in sync with the
   *  claude JSON config shape written by ensureSessionMcpConfig(). */
  private buildCodexMcpArgs(sessionId: string): string[] | undefined {
    if (!this.mcpAutoInject) return undefined
    const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    const args: string[] = []
    args.push('-c', `mcp_servers.orchestron.command=${q('node')}`)
    args.push('-c', `mcp_servers.orchestron.args=[${q(this.mcpAutoInject.mcpServerPath)}]`)
    args.push('-c', `mcp_servers.orchestron.env.ORCHESTRON_API_URL=${q(this.mcpAutoInject.apiUrl)}`)
    args.push('-c', `mcp_servers.orchestron.env.ORCHESTRON_TOKEN=${q(this.mcpAutoInject.token)}`)
    args.push('-c', `mcp_servers.orchestron.env.ORCHESTRON_SESSION_ID=${q(sessionId)}`)
    return args
  }

  /** Write a per-session MCP config that exposes the orchestron server to
   *  the child agent. Returns the file path, or undefined if auto-inject
   *  is not configured. Currently CLAUDE-only — Codex uses buildCodexMcpArgs()
   *  above which returns inline `-c` flags instead. */
  private async ensureSessionMcpConfig(sessionId: string, agentType?: import('@agent-hq-orchestron/shared').AgentType): Promise<string | undefined> {
    if (!this.mcpAutoInject) return undefined
    if (agentType && agentType !== 'claude') return undefined
    const cfg = {
      mcpServers: {
        orchestron: {
          command: 'node',
          args: [this.mcpAutoInject.mcpServerPath],
          env: {
            ORCHESTRON_API_URL: this.mcpAutoInject.apiUrl,
            ORCHESTRON_TOKEN: this.mcpAutoInject.token,
            ORCHESTRON_SESSION_ID: sessionId,
          },
        },
      },
    }
    const p = this.mcpConfigPath(sessionId)
    await writeJson(p, cfg)
    return p
  }

  private sessionPath(uuid: string): string {
    return path.join(this.sessionsDir, `${uuid}.json`)
  }

  /** Generic in-process serializer used by spawn() and by every mutating
   *  lifecycle method (reopen/respawn/clone/adopt/archive/kill/
   *  deleteRecord/updateMetadata). Callers pick a key — `spawn:${parent}`
   *  for delegation-guardrail TOCTOU, `uuid:${id}` for lifecycle races
   *  that would otherwise clobber the same record from two concurrent
   *  handlers. Not a cross-process lock (would need a filesystem lock or
   *  SQLite); MCP + the local HTTP API are the only concurrent callers
   *  and both live inside this Node process. */
  private locks = new Map<string, Promise<void>>()

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (this.locks.has(key)) {
      try { await this.locks.get(key) } catch { /* prior holder failed — proceed */ }
    }
    let release!: () => void
    const p = new Promise<void>((r) => { release = r })
    this.locks.set(key, p)
    try {
      return await fn()
    } finally {
      this.locks.delete(key)
      release()
    }
  }

  /**
   * Does `uuid` still belong to the process behind `handle`?
   *
   * Every completion path (completeSpawn, completeHeadlessSpawn,
   * completeReopen, landHeadlessTurn) is fire-and-forget, so it can still be
   * in flight when the user kills the session and immediately reopens or
   * respawns it. The revival writes a new handle; the stale completion then
   * arrives and transitions a session it no longer owns — most visibly
   * dragging a freshly-revived `idle` session back to `running` behind a
   * process that is already dead.
   *
   * The handle name is unique per spawn / resume / turn, which makes it the
   * natural ownership token. A completion whose handle no longer matches the
   * record simply stops.
   */
  private async stillOwns(uuid: string, handle: TmuxHandle): Promise<boolean> {
    const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    return !!rec && rec.tmuxName === handle.tmuxName
  }

  async spawn(spawnConfig: SpawnConfig): Promise<SessionMetadata> {
    const key = `spawn:${spawnConfig.parentSessionId ?? '__no_parent__'}`
    return this.withLock(key, () => this._spawnUnlocked(spawnConfig))
  }

  private async _spawnUnlocked(spawnConfig: SpawnConfig): Promise<SessionMetadata> {
    const active = await this.countActiveSessions()
    if (active >= this.maxConcurrent) {
      throw new PoolFullError(this.maxConcurrent)
    }

    // Delegation guardrails: prevent infinite child-of-child spawning and
    // per-parent spam.
    if (spawnConfig.parentSessionId) {
      const MAX_DEPTH = 5           // grandparent → parent → ... → self, max chain
      const MAX_CHILDREN = 10        // per parent
      const RATE_LIMIT_WINDOW_MS = 60_000
      const RATE_LIMIT_MAX = 5       // spawns/minute per parent

      // Walk parent chain to compute depth
      let depth = 1
      let cur = spawnConfig.parentSessionId
      while (cur && depth < MAX_DEPTH + 1) {
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(cur), null)
        if (!rec || !rec.parentSessionId) break
        cur = rec.parentSessionId
        depth += 1
      }
      if (depth > MAX_DEPTH) {
        throw new Error(`Delegation depth limit reached (${MAX_DEPTH}). Parent chain too long.`)
      }

      // Count existing children of this parent
      const all = await this.list()
      const children = all.filter((s) => s.parentSessionId === spawnConfig.parentSessionId)
      if (children.length >= MAX_CHILDREN) {
        throw new Error(`Parent ${spawnConfig.parentSessionId.slice(0, 8)} already has ${children.length} children (max ${MAX_CHILDREN})`)
      }

      // Rate limit: how many children spawned in the last window
      const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS
      const recent = children.filter((s) => new Date(s.startedAt).getTime() > cutoff)
      if (recent.length >= RATE_LIMIT_MAX) {
        throw new Error(`Parent ${spawnConfig.parentSessionId.slice(0, 8)} spawn rate limit: ${RATE_LIMIT_MAX} per minute`)
      }
    }

    const uuid = crypto.randomUUID()
    return this.withNewName(spawnConfig.name, uuid, (name) => this.launchSpawn(uuid, name, spawnConfig))
  }

  private async launchSpawn(uuid: string, name: string | undefined, spawnConfig: SpawnConfig): Promise<SessionMetadata> {
    const adapter = this.registry.getOrThrow(spawnConfig.agentType)
    if (spawnConfig.remoteControl) this.assertRemoteAllowed({ ...spawnConfig, name, metadata: {} })
    const mcpConfigPath = await this.ensureSessionMcpConfig(uuid, spawnConfig.agentType)
    const mcpConfigInline = spawnConfig.agentType === 'codex'
      ? this.buildCodexMcpArgs(uuid)
      : undefined
    // Effective config dir: harness-specific. Route layer resolves the
    // right env-var per harness (CLAUDE_CONFIG_DIR for claude, CODEX_HOME
    // for codex). For claude we also cascade to CLAUDE_CONFIG_DIR env and
    // ~/.claude default via effectiveClaudeConfigDir. Codex adapter reads
    // CODEX_HOME env internally when passed undefined.
    const { effectiveClaudeConfigDir, mangleCwd } = await import('../adapters/claude.js')
    const effectiveConfigDir = spawnConfig.agentType === 'claude'
      ? effectiveClaudeConfigDir(spawnConfig.configDir)
      : spawnConfig.configDir
    // Resolve once, here, and persist the resolved boolean — downstream code
    // then never has to re-derive it from a project record that may since
    // have been edited. `?? true` via resolveUseTmux, then the global
    // headless switch on top (the route coerces too; this catches internal
    // callers that never went through a request body).
    const useTmux = this.resolveUseTmuxMasked(spawnConfig.useTmux, 'spawn', uuid)
    // Same-harness model check: project defaults might carry a Claude model
    // that Codex would reject at spawn. Drop the model if it looks like the
    // wrong family; adapter will fall back to its own default (gpt-6-astra
    // for codex, sonnet for claude).
    const effectiveModel = filterModelForHarness(spawnConfig.model, spawnConfig.agentType)
    await this.ensureMemorySymlink(spawnConfig.agentType, effectiveConfigDir, spawnConfig.workspace)
    const outputSchemaPath = await this.ensureOutputSchemaPath(useTmux)
    const spawnedAt = Date.now()
    const handle = await adapter.spawn({ ...spawnConfig, ...await this.launchFields({ id: uuid, name, remoteControl: spawnConfig.remoteControl || undefined }), useTmux, model: effectiveModel, configDir: effectiveConfigDir, mcpConfigPath, mcpConfigInline, outputSchemaPath })

    // Codex thread_id capture happens async in completeSpawn() via SQLite
    // (see captureCodexThreadId call after sendPrompt). We used to block here
    // waiting up to 40s for waitTuiReady + captureNewSessionId, but that
    // scanned the rollout dir which interactive TUI never writes — always
    // returned empty ids and just froze the HTTP response, causing the
    // client's spawn modal to hang. Session record is written with empty
    // claudeSessionUuid; completeSpawn patches it once SQLite has the row.

    const now = new Date().toISOString()
    const session: SessionMetadata = {
      id: uuid,
      name,
      projectId: spawnConfig.projectId,
      agentType: spawnConfig.agentType,
      model: spawnConfig.model,
      effort: spawnConfig.effort,
      status: 'spawning',
      parentSessionId: spawnConfig.parentSessionId ?? null,
      detached: spawnConfig.detached ?? false,
      claudeSessionUuid: handle.claudeUuid,
      tmuxName: handle.tmuxName,
      jsonlPath: handle.jsonlPath,
      configDir: effectiveConfigDir,
      cwdSlug: mangleCwd(spawnConfig.workspace),
      useTmux,
      keepAwake: spawnConfig.keepAwake ?? false,
      remoteControl: spawnConfig.remoteControl || undefined,
      initialPrompt: spawnConfig.initialPrompt,
      finalResponse: null,
      tokenUsage: null,
      costUsd: null,
      startedAt: now,
      endedAt: null,
      lastActivityAt: now,
      metadata: {},
    }

    await writeJson(this.sessionPath(uuid), session)

    // Fire-and-forget: complete the spawn lifecycle async so the HTTP response is fast.
    // Dismisses trust folder / theme picker, waits for TUI ready, pastes prompt, then transitions.
    // Passes spawnConfig so completeSpawn can re-spawn on transient tmux/claude-boot failure.
    this.completeSpawn(uuid, adapter, handle, spawnConfig.initialPrompt, spawnConfig, spawnedAt).catch(async (err: unknown) => {
      const msg = (err as Error).message ?? String(err)
      console.error(`[session-manager] completeSpawn failed for ${uuid}: ${msg}`)
      try {
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (rec && rec.status === 'spawning') {
          await this.transition(uuid, 'failed').catch(() => {})
          const failed = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
          if (failed) {
            failed.failureReason = msg
            await writeJson(this.sessionPath(uuid), failed)
          }
        }
      } catch { /* ignore */ }
    })

    return session
  }

  private async completeSpawn(
    uuid: string,
    adapter: import('@agent-hq-orchestron/shared').AgentAdapter,
    handle: import('@agent-hq-orchestron/shared').TmuxHandle,
    prompt: string,
    spawnConfig?: SpawnConfig,
    spawnedAt?: number,
  ): Promise<void> {
    // Headless: the child is already running the turn (prompt was in argv).
    // No TUI to wait for, nothing to paste — just follow it to exit.
    if (handle.headless) {
      await this.completeHeadlessSpawn(uuid, adapter, handle)
      return
    }

    let currentHandle = handle
    let attempt = 0
    const MAX_ATTEMPTS = 2

    while (true) {
      try {
        // TUI ready (auto-dismisses trust/menu interstitials) — 30s timeout for cold start
        await adapter.waitTuiReady(currentHandle, 30_000)
        break
      } catch (err: unknown) {
        const msg = (err as Error).message ?? ''
        // Only retry when the tmux pane vanished early (Claude subprocess died
        // at boot — usually a transient auth/subscription glitch). Other errors
        // (timeouts on interstitials etc.) propagate.
        const paneDied = msg.includes('can\'t find pane') || msg.includes('no such pane')
        attempt += 1
        if (!paneDied || attempt >= MAX_ATTEMPTS || !spawnConfig) {
          throw err
        }
        console.warn(`[session-manager] tmux pane died for ${uuid}, respawning (attempt ${attempt + 1}/${MAX_ATTEMPTS})`)
        // Clean up dead tmux (best-effort) and respawn with fresh claude UUID.
        await adapter.kill(currentHandle).catch(() => {})
        const newHandle = await adapter.spawn({ ...spawnConfig, ...await this.launchFields(await this.launchRecord(uuid)) })
        currentHandle = newHandle

        // Update the session record with the new tmux/claude handles.
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (rec) {
          rec.tmuxName = newHandle.tmuxName
          rec.claudeSessionUuid = newHandle.claudeUuid
          rec.jsonlPath = newHandle.jsonlPath
          await writeJson(this.sessionPath(uuid), rec)
        }
      }
    }

    if (!(await this.stillOwns(uuid, currentHandle))) return
    await this.transition(uuid, 'waiting')

    // Paste initial prompt + Enter
    const pasteTs = Date.now()
    // Before the prompt goes in, so that a short answer can't slip past.
    const from = transcriptSize(currentHandle.jsonlPath)
    await adapter.sendPrompt(currentHandle, prompt)
    if (!(await this.stillOwns(uuid, currentHandle))) return
    await this.transition(uuid, 'running')

    // Codex interactive TUI: capture thread_id from SQLite after prompt paste.
    // SQLite is only written once codex starts processing, so we poll here
    // (post-paste) rather than pre-paste where the DB would be empty.
    if (spawnConfig?.agentType === 'codex' && currentHandle.claudeUuid === '') {
      captureCodexThreadId(spawnConfig.configDir, spawnedAt ?? pasteTs, 30_000).then(async (threadId) => {
        if (!threadId) return
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (rec && !rec.claudeSessionUuid) {
          rec.claudeSessionUuid = threadId
          await writeJson(this.sessionPath(uuid), rec)
        }
      }).catch(() => {})
    }

    if (currentHandle.jsonlPath) {
      this.watchForTurnEnd(uuid, currentHandle.jsonlPath, { from, prompt })
    }
  }

  /**
   * Headless spawn lifecycle: `spawning → running → idle | needs_input`.
   *
   * A headless session is NOT single-shot any more. The child process is
   * ephemeral — one process per turn — but the *session* persists, exactly as
   * a tmux one does, and comes to rest in `idle` ready for the next
   * `-p --resume` turn. Phase 1 landed a finished run in `succeeded`, which
   * conflated "the process exited" with "the user is done with this session";
   * `succeeded` is now reached only through Archive, same as tmux.
   *
   * Differences from the tmux path that remain, all because the process is
   * ephemeral rather than long-lived:
   *  - no waitTuiReady / interstitial dismissal — `-p` and `exec` have no TUI
   *  - no sendPrompt — the prompt is in argv, one prompt per child
   *  - no turn watcher — the harness emits no `turn_duration` in headless
   *    mode; process exit IS the turn boundary
   *  - sleeping is symbolic — the idle sweeper still moves a stale session to
   *    `sleeping` for the dashboard's sake, but nothing is released and the
   *    wake-up is free (see armIdleSweeper / warmShutdown / sendHeadlessTurn)
   *  - a headless session at rest costs nothing, so neither `idle` nor
   *    `sleeping` occupies a pool cap slot (see countActiveSessions)
   */
  private async completeHeadlessSpawn(
    uuid: string,
    adapter: import('@agent-hq-orchestron/shared').AgentAdapter,
    handle: TmuxHandle,
  ): Promise<void> {
    if (!(await this.stillOwns(uuid, handle))) return
    await this.transition(uuid, 'running')
    await this.finishHeadlessTurn(uuid, adapter, handle)
  }

  /**
   * Await one headless child's exit and land the session.
   *
   * Shared by the initial spawn and by every follow-up turn from sendInput,
   * so a turn is reconciled identically however it was started. Assumes the
   * session is already in `running`.
   *
   * Landing rules:
   *   exit 0 + structured inquiry  → `needs_input` (+ pendingInquiry set)
   *   exit 0                       → `idle`
   *   interrupted by the user      → `idle` (the turn was cut short on purpose)
   *   anything else                → `failed` (+ failureReason from stderr)
   */
  private async finishHeadlessTurn(
    uuid: string,
    adapter: import('@agent-hq-orchestron/shared').AgentAdapter,
    handle: TmuxHandle,
  ): Promise<void> {
    const result: HeadlessResult = adapter.awaitHeadlessExit
      ? await adapter.awaitHeadlessExit(handle)
      : { exitCode: null, stderr: `adapter '${adapter.name}' does not support headless mode` }

    // Reconcile under the session lock. The read-check-write below races a
    // concurrent Kill otherwise: kill writes `killed`, this reads the
    // pre-kill record, and the write puts `running` back — the session then
    // sits `running` forever behind a process that is already reaped. The
    // window is small but it is exactly the moment a user reaches for Kill.
    return this.withLock(`uuid:${uuid}`, () => this.landHeadlessTurn(uuid, handle, result))
  }

  /** Record-mutating half of finishHeadlessTurn. Always called under the
   *  session lock — see the comment at its only call site. */
  private async landHeadlessTurn(uuid: string, handle: TmuxHandle, result: HeadlessResult): Promise<void> {
    // Ownership: a turn that has been superseded (killed then respawned,
    // reopened into another mode) must not land its result on the new one.
    if (!(await this.stillOwns(uuid, handle))) {
      this.headlessInterrupts.delete(uuid)
      return
    }
    // Re-read: the record may have moved on while the child ran — most
    // importantly a user Kill, which already put it in a terminal state.
    // Transitioning again would throw InvalidTransitionError.
    const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!rec) {
      this.headlessInterrupts.delete(uuid)
      return
    }
    const TERMINAL: SessionStatus[] = ['succeeded', 'failed', 'killed']
    if (TERMINAL.includes(rec.status)) {
      this.headlessInterrupts.delete(uuid)
      return
    }

    // An interrupt SIGTERMs the child, which surfaces here as a non-zero /
    // signal exit. That is a user decision, not a failure, so consume the
    // marker and land on idle with whatever the turn managed to produce.
    const interrupted = this.headlessInterrupts.delete(uuid)

    const patched: SessionMetadata = { ...rec }

    // Codex mints its own thread id and only announces it on stdout, so this
    // is the one chance to capture it. Claude pre-assigns via --session-id
    // and reports the same value back, so the assignment is a no-op there.
    if (result.sessionId && !patched.claudeSessionUuid) {
      patched.claudeSessionUuid = result.sessionId
      if (!patched.jsonlPath && patched.agentType === 'codex') {
        const { findCodexRolloutPath } = await import('../adapters/codex.js')
        patched.jsonlPath = (await findCodexRolloutPath(patched.configDir, result.sessionId)) ?? ''
      }
    }

    // With structured output on, finalResponse is a JSON document rather than
    // prose. parseHeadlessResultDocument is forgiving by design — a plain
    // string comes back as `{summary: <that string>, inquiry: null}` — so this
    // is safe to run unconditionally, including when the flag is off or the
    // model ignored the schema.
    const doc = parseHeadlessResultDocument(result.finalResponse)
    if (result.finalResponse != null) patched.finalResponse = doc.summary
    if (result.tokenUsage) patched.tokenUsage = result.tokenUsage
    // Accumulate rather than overwrite. Each `-p --resume` turn is its own
    // process, so `total_cost_usd` is that turn's total, not the session's:
    // assigning it made turn 2 (0.0062) erase turn 1 (0.0204) and left the
    // record reading as a fraction of what the session actually cost. Reset to
    // null on respawn/fork, which is a new run and correctly starts at zero.
    //
    // This fixes the field, not the whole picture: a tmux session still records
    // 0, because cost is parsed out of the headless result envelope that path
    // never produces. /api/metrics prices tmux turns from the JSONL and is the
    // authority for anything that has to be right — a budget gate included.
    if (result.costUsd != null) patched.costUsd = (patched.costUsd ?? 0) + result.costUsd

    const ok = result.exitCode === 0 || interrupted
    // An inquiry from a turn that then failed is not actionable — the process
    // died, so there is nothing to resume into. Only honour it on a clean run.
    const claimed = result.exitCode === 0 ? doc.inquiry : null
    // ...and not every inquiry on a clean run is real. When `--json-schema` is
    // on, Claude Code nudges a model that finished without calling
    // StructuredOutput, and a model with nothing left to ask fills the
    // schema's optional `inquiry` with filler — parking a session that had
    // fully answered in `needs_input` forever (NF17). isCoercedInquiry reads
    // the provenance the adapter collected off the stream.
    const coerced =
      claimed != null &&
      isCoercedInquiry({
        enforceNudged: result.enforceNudged,
        preNudgeAssistantText: result.preNudgeAssistantText,
      })
    if (coerced) {
      console.info(
        `[session-manager] ${uuid.slice(0, 8)} discarded a coerced inquiry ` +
          `(structured-output enforcement, no question in the model's own reply): ` +
          `${JSON.stringify(claimed?.message ?? '').slice(0, 160)}`,
      )
    }
    const inquiry = coerced ? null : claimed
    patched.pendingInquiry = inquiry
    if (!ok) {
      patched.failureReason = result.stderr
        ? `headless exit ${result.exitCode ?? 'signal'}: ${result.stderr}`
        : `headless exit ${result.exitCode ?? 'signal'}`
    } else {
      // A turn that succeeded clears a stale reason from an earlier one.
      patched.failureReason = undefined
    }

    await writeJson(this.sessionPath(uuid), patched)
    await this.transition(uuid, !ok ? 'failed' : inquiry ? 'needs_input' : 'idle')
  }

  /**
   * Run one follow-up turn on a headless session.
   *
   * Every turn is a fresh child process resuming the same conversation —
   * `claude -p --resume <uuid>` / `codex exec resume <thread_id>`. The
   * harness appends to the transcript it already owns and reports the same
   * session id back, so `claudeSessionUuid`, `jsonlPath` and `cwdSlug` on the
   * record survive untouched across turns.
   *
   * Returns as soon as the child is launched; `finishHeadlessTurn` lands the
   * session when it exits, exactly as it does for the initial spawn. That
   * keeps POST /input fast and means one code path reconciles every turn.
   *
   * Deliberately narrower than the tmux path in two ways:
   *
   *  - No queue-during-run. A tmux TUI buffers a paste and runs it as the
   *    next turn; a headless child has no input channel at all, and starting
   *    a second `--resume` against a live one would have two processes
   *    appending to the same JSONL. `running` is refused.
   *  - No cold-start on wake. A headless session does sleep (see
   *    armIdleSweeper), but symbolically: nothing was released, so waking is
   *    a `sleeping → idle` record write and then the ordinary turn below.
   *    The tmux wake-up branch in sendInput — spawn, waitTuiReady, retry — is
   *    never reached for headless, and must not be: its `tmuxName` is a spent
   *    synthetic handle with nothing listening on it.
   */
  private async sendHeadlessTurn(
    uuid: string,
    session: SessionMetadata,
    prompt: string,
  ): Promise<SessionMetadata> {
    const ALLOWED: SessionStatus[] = ['idle', 'needs_input', 'busy', 'sleeping']
    if (!ALLOWED.includes(session.status)) {
      throw new Error(
        session.status === 'running' || session.status === 'spawning'
          ? `Cannot send input while a headless turn is still running — headless has no input queue. Wait for it to finish, or interrupt it first.`
          : `Cannot send input while session is ${session.status}`,
      )
    }
    if (!session.claudeSessionUuid) {
      throw new Error(
        'Cannot send input: this headless session has no harness session id — its first run failed before the harness reported one. Respawn instead.',
      )
    }
    if (!this.projectResolver) {
      throw new Error('Cannot send input to a headless session: project resolver not wired')
    }

    // Symbolic wake — a record write, no process. Deliberately after the
    // guards above: a send that is going to be refused must leave the session
    // asleep rather than half-woken into `idle` with a sweeper re-armed.
    if (session.status === 'sleeping') {
      session = await this.transition(uuid, 'idle')
    }

    const proj = await this.projectResolver(session.projectId)
    return this.startHeadlessTurn(uuid, session, prompt, proj.path, {
      model: session.model ?? proj.defaultModel,
      effort: session.effort ?? proj.defaultEffort,
    })
  }

  /**
   * Launch one headless child against an existing conversation and hand the
   * landing off to `finishHeadlessTurn`.
   *
   * Split out of sendHeadlessTurn because fork-into-headless needs exactly
   * the same sequence for the seed prompt, and it already knows its workspace
   * (so it must not go back through the project resolver).
   *
   * Returns once the child is launched, not once it finishes.
   */
  private async startHeadlessTurn(
    uuid: string,
    session: SessionMetadata,
    prompt: string,
    workspace: string,
    opts: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel } = {},
  ): Promise<SessionMetadata> {
    // A turn is starting, so the session is not resting any more. Disarm
    // before the async work below: the record still says `idle` until the
    // transition at the end of this method, and a sweeper that fires in
    // between would sleep a session whose turn is already under way.
    this.clearIdleSweeper(uuid)
    const adapter = this.registry.getOrThrow(session.agentType)
    await this.ensureMemorySymlink(session.agentType, session.configDir, workspace)
    // Regenerate per-turn so a rotated token / moved API URL takes effect on
    // the next turn rather than at the next spawn.
    const mcpConfigPath = await this.ensureSessionMcpConfig(uuid, session.agentType)
    const mcpConfigInline = session.agentType === 'codex' ? this.buildCodexMcpArgs(uuid) : undefined
    const outputSchemaPath = await this.ensureOutputSchemaPath(false)

    const handle = await adapter.resume(session.claudeSessionUuid, {
      ...await this.launchFields(await this.launchRecord(uuid)),
      workspace,
      // Must be the SAME configDir the session was spawned with: the harness
      // finds a conversation by scanning that dir and nothing else, so a
      // different one means "No conversation found" on a perfectly good id.
      configDir: session.configDir,
      model: opts.model ?? session.model,
      effort: opts.effort ?? session.effort,
      mcpConfigPath,
      mcpConfigInline,
      outputSchemaPath,
      useTmux: false,
      prompt,
    })

    // The handle name is fresh per turn so a kill aimed at this turn cannot
    // reap the next one; persist it or `handleFor` would still point at the
    // previous turn's child. jsonlPath is refreshed too — for codex it is
    // globbed from the rollout tree and may only now exist.
    const refreshed = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    await writeJson(this.sessionPath(uuid), {
      ...(refreshed ?? session),
      tmuxName: handle.tmuxName,
      jsonlPath: handle.jsonlPath || (refreshed ?? session).jsonlPath,
      // The question, if there was one, has now been answered.
      pendingInquiry: null,
    })

    const updated = await this.transition(uuid, 'running')

    this.finishHeadlessTurn(uuid, adapter, handle).catch(async (err: unknown) => {
      const msg = (err as Error).message ?? String(err)
      console.error(`[session-manager] headless turn failed for ${uuid}: ${msg}`)
      try {
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (rec && rec.status === 'running') {
          await this.transition(uuid, 'failed').catch(() => {})
          const failed = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
          if (failed) {
            failed.failureReason = msg
            await writeJson(this.sessionPath(uuid), failed)
          }
        }
      } catch { /* ignore */ }
    })

    return updated
  }

  async sendInput(uuid: string, prompt: string): Promise<SessionMetadata> {
    let session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    // Headless: each turn is its own `-p --resume` / `exec resume` child.
    // MUST stay ahead of the sleeping branch below — a sleeping headless
    // session wakes for free inside sendHeadlessTurn, and the tmux cold-start
    // path would spawn a TUI against a record that asked not to have one.
    if (!resolveUseTmux(session.useTmux)) {
      return this.sendHeadlessTurn(uuid, session, prompt)
    }

    // Wake-up path (tmux only): session is sleeping → cold-start tmux with
    // --resume, wait for TUI ready, then fall through to the normal paste
    // flow. Here the sleep really did release a window, so waking costs a
    // spawn; the headless counterpart is a record write.
    if (session.status === 'sleeping') {
      if (!this.projectResolver) {
        throw new Error('Cannot wake sleeping session: project resolver not wired')
      }
      const proj = await this.projectResolver(session.projectId)
      const adapter = this.registry.getOrThrow(session.agentType)
      await this.ensureMemorySymlink(session.agentType, session.configDir, proj.path)

      // Claude subprocess sometimes dies within a few seconds of boot
      // (transient auth / quota / MCP-connect flakiness). Same retry pattern
      // as completeSpawn — attempt twice with a fresh mcp config each time,
      // then surface a clean error so the client can retry.
      let handle: import('@agent-hq-orchestron/shared').TmuxHandle | null = null
      let lastErr: Error | null = null
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const mcpConfigPath = await this.ensureSessionMcpConfig(uuid)
          handle = await adapter.resume(session.claudeSessionUuid, {
            ...await this.launchFields(await this.launchRecord(uuid)),
            workspace: proj.path,
            configDir: session.configDir,   // wake-up must use SAME configDir as spawn
            model: session.model ?? proj.defaultModel,
            effort: session.effort ?? proj.defaultEffort,
            mcpConfigPath,
          })
          await adapter.waitTuiReady(handle, 15_000)
          break
        } catch (err) {
          lastErr = err as Error
          // Tear down the failed tmux if it exists, then retry once.
          if (handle) {
            await adapter.kill(handle).catch(() => {})
            handle = null
          }
          if (attempt === 2) break
          await new Promise((r) => setTimeout(r, 500))
        }
      }

      if (!handle) {
        // Leave the session in 'sleeping' so a subsequent send can retry.
        // Don't drag it into 'failed' — that'd hide the resumable state.
        throw new Error(
          `Wake-up failed after 2 attempts: ${lastErr?.message ?? 'unknown'}. Session stays sleeping — try sending again.`,
        )
      }

      // Persist new tmux + jsonl path only after TUI is confirmed ready.
      // From a fresh read: `session` is as old as the cold start took, and a
      // sleeping session can be renamed in the meantime.
      const latest = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      await writeJson(this.sessionPath(uuid), {
        ...(latest ?? session),
        tmuxName: handle.tmuxName,
        jsonlPath: handle.jsonlPath,
        status: 'spawning',
        endedAt: null,
        idleSince: null,
      })
      await this.transition(uuid, 'waiting')
      // Re-read after wake-up so downstream sees fresh tmux name.
      session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (!session) throw new Error(`Session vanished during wake-up: ${uuid}`)
    }

    // Allow queue-during-run: Claude TUI buffers the pasted input and sends
    // it as the next turn after the current one finishes. Only reject when
    // the session is terminal or still initializing.
    const INPUT_ALLOWED: SessionStatus[] = ['needs_input', 'idle', 'busy', 'waiting', 'running']
    if (!INPUT_ALLOWED.includes(session.status)) {
      throw new Error(`Cannot send input while session is ${session.status}`)
    }

    const adapter = this.registry.getOrThrow(session.agentType)
    const handle = handleFor(session)

    // Dismiss any stale interstitial (e.g. "Teach auto mode?" modal that Claude
    // may pop up between turns) before pasting the prompt. Short timeout — if
    // the TUI is already ready this returns immediately.
    if (adapter.closeDialog && adapter.dialogOpen) await this.clearInputLine(session, handle)
    else await adapter.waitTuiReady(handle, 10_000).catch(() => { /* proceed anyway */ })

    // Before the prompt goes in, so that a short answer can't slip past. The
    // turn may have ended since we last looked.
    session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null) ?? session
    const { from, turn } = await this.turnSoFar(session)
    if (session.status !== 'running') {
      await adapter.sendPrompt(handle, prompt)
      const updated = await this.transition(uuid, 'running')
      this.watchForTurnEnd(uuid, session.jsonlPath, { from, prompt })
      return updated
    }

    // Claude puts it in its queue, or takes it as the next turn if this one
    // ends while we type. Either way the session runs until that is done too.
    if (session.agentType === 'claude') turn.expect()
    this.watchForTurnEnd(uuid, session.jsonlPath, { from, turn })
    const watcher = this.turnWatchers.get(uuid)
    await adapter.sendPrompt(handle, prompt)
    const now = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!now) return session
    // The watcher before this one was just writing down the end of the turn.
    if ((now.status === 'idle' || now.status === 'busy') && watcher && this.turnWatchers.get(uuid) === watcher) {
      return this.transition(uuid, 'running')
    }
    // Bump activity manually — no transition fires, so the record would
    // otherwise stay at whatever lastActivityAt it had, and the dashboard
    // wouldn't reflect the queued input.
    await this.withLock(`state:${uuid}`, async () => {
      const fresh = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (fresh) await writeJson(this.sessionPath(uuid), { ...fresh, lastActivityAt: new Date().toISOString() })
    })
    return now
  }

  /** Make sure that what is typed now lands on the input line, or refuse. */
  private async clearInputLine(session: SessionMetadata, handle: TmuxHandle): Promise<void> {
    const adapter = this.registry.getOrThrow(session.agentType)
    if (!await adapter.dialogOpen!(handle)) return
    // Esc would interrupt the turn.
    if ((await this.turnSoFar(session)).turn.open) {
      throw new Error('Cannot send input while the session waits for an answer in the middle of a turn. Answer it first, or interrupt the turn')
    }
    if (!await adapter.closeDialog!(handle)) {
      throw new Error('Cannot send input: something covers the input line and does not close. Attach to the session to see what it is')
    }
  }

  /** Where the transcript ends now, and whether the model is at work there. */
  private async turnSoFar(session: SessionMetadata): Promise<{ from: number; turn: TurnTracker }> {
    if (session.status !== 'running') return { from: transcriptSize(session.jsonlPath), turn: new TurnTracker() }
    const watcher = this.turnWatchers.get(session.id)
    const watch = watcher && this.turnWatches.get(watcher)
    if (!watch) return { from: transcriptSize(session.jsonlPath), turn: new TurnTracker(true) }
    const { lines, newOffset } = await readJsonlFrom(session.jsonlPath, watch.from).catch(() => ({ lines: [], newOffset: watch.from }))
    const turn = watch.start.copy()
    for (const line of lines) turn.feed(line)
    return { from: newOffset, turn }
  }

  /**
   * Some commands open a dialog, such as `/cost`, and the transcript says
   * nothing about it, nor about its end. The session waits for someone to close
   * it, or for the next prompt, which does.
   */
  private async watchForDialog(uuid: string, tailer: TranscriptTailer, turn: TurnTracker): Promise<void> {
    const look = async (wait: number, status: SessionStatus): Promise<boolean | null> => {
      await new Promise((resolve) => { setTimeout(resolve, wait).unref() })
      // Null once something else has happened to the session.
      const current = async () => {
        const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        const watcher = this.turnWatchers.get(uuid)
        return session?.status === status && (status === 'running' ? watcher === tailer && !turn.open : !watcher) ? session : null
      }
      const session = await current()
      if (!session) return null
      const open = await this.registry.getOrThrow(session.agentType).dialogOpen?.(handleFor(session)).catch(() => null)
      return open !== undefined && await current() ? open : null
    }

    let open: boolean | null = false
    for (const wait of DIALOG_LOOKS_MS) {
      open = await look(wait, 'running')
      if (open !== false) break
    }
    if (!open) return
    tailer.close()
    this.turnWatchers.delete(uuid)
    await this.transition(uuid, 'needs_input').catch(() => {})
    while (open) open = await look(DIALOG_CLOSED_POLL_MS, 'needs_input')
    if (open === false) await this.transition(uuid, 'idle').catch(() => {})
  }

  /**
   * Safety-net reconciliation: ends the turn when the transcript says that it
   * is over and the session still reads `running`. Called by the transcript
   * polling endpoint, so every two seconds while the session's page is open,
   * and then mostly while the watcher is busy ending the turn itself.
   */
  async reconcileTurnEnd(uuid: string, lastAssistantText: string): Promise<void> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session || session.status !== 'running') return
    // Headless turns end when the child exits, full stop. A transcript-driven
    // reconcile here would race finishHeadlessTurn and could flip the session
    // to idle while its process is still working.
    if (!resolveUseTmux(session.useTmux)) return
    const watcher = this.turnWatchers.get(uuid)
    const watch = watcher && this.turnWatches.get(watcher)
    let next: SessionStatus = textAsksQuestion(lastAssistantText) ? 'needs_input' : 'idle'
    if (session.agentType === 'claude') {
      // This turn may be over, but there is a prompt in the queue. Once is
      // enough: every look puts off the one before it.
      if (watch?.now.pending) {
        if (watch.now.open) {
          watch.now.cut()
          watch.look()
        }
        return
      }
      // It knows about background commands, and whether the next turn is on.
      if (watch) return watch.look(lastAssistantText)
      if (next === 'idle') next = await this.restStatus(session)
      const now = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (now?.status === 'running' && !this.turnWatchers.has(uuid)) await this.transition(uuid, next).catch(() => {})
      return
    }
    await this.transition(uuid, next).catch(() => {})
    // Close any dangling watcher for cleanliness
    const w = this.turnWatchers.get(uuid)
    if (w) {
      w.close()
      this.turnWatchers.delete(uuid)
    }
  }

  /**
   * Mid-turn reconciliation: transitions running→needs_input when Claude's
   * TUI is showing an AskUserQuestion selector that requires an answer.
   * Claude does NOT emit `turn_duration` until the user answers the modal,
   * so `reconcileTurnEnd` above never fires — the session would otherwise
   * appear stuck at `running` in the dashboard list until someone opens the
   * session detail and picks an answer. Called by the transcript polling
   * endpoint when it sees a pending AskUserQuestion (tool_use without a
   * matching later tool_result).
   */
  async reconcilePendingUserQuestion(uuid: string): Promise<void> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session || session.status !== 'running') return
    if (ALLOWED_TRANSITIONS[session.status].includes('needs_input')) {
      await this.transition(uuid, 'needs_input').catch(() => {})
    }
  }

  /**
   * Interrupt the current turn — send Escape to the Claude TUI which aborts
   * the API call in progress without killing the session. Session transitions
   * back to `idle` once tailer sees `turn_duration` or timeout.
   */
  async interrupt(uuid: string): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    // `busy` too: Claude may have gone on by itself.
    const INTERRUPTIBLE: SessionStatus[] = ['running', 'needs_input', 'idle', 'busy']
    if (!INTERRUPTIBLE.includes(session.status)) {
      throw new Error(`Cannot interrupt session in ${session.status} state`)
    }

    // Headless: there is no TUI to send Escape to, but there IS a child
    // process, and now that a headless session survives its turn, stopping
    // one turn has to be possible without ending the session. SIGTERM the
    // child and mark the interrupt so finishHeadlessTurn reads the resulting
    // signal exit as deliberate and lands on `idle` instead of `failed`.
    //
    // Between turns there is no child at all, so an interrupt is a no-op on
    // an already-idle session — same as pressing Escape at a tmux prompt.
    if (!resolveUseTmux(session.useTmux)) {
      if (session.status !== 'running') return session
      this.headlessInterrupts.add(uuid)
      const adapter = this.registry.getOrThrow(session.agentType)
      try {
        await adapter.kill(handleFor(session))
      } catch (err) {
        // Nothing was signalled, so nothing will consume the marker.
        this.headlessInterrupts.delete(uuid)
        throw err
      }
      // finishHeadlessTurn owns the transition — it is already awaiting the
      // exit promise and will land the session once the child is reaped.
      // Racing it with a transition here would throw on the second write.
      return session
    }

    const handle = handleFor(session)

    // Claude goes on with what is in its queue, so the session stays `running`.
    const { from, turn } = await this.turnSoFar(session)
    let goesOn = session.status === 'running' && turn.pending
    if (goesOn) {
      turn.cut()
      this.watchForTurnEnd(uuid, session.jsonlPath, { from, turn })
    }

    // Send Escape via tmux — Claude TUI interprets as interrupt-turn.
    // Fallback silently if tmux is dead.
    const watcher = this.turnWatchers.get(uuid)
    const adapter = this.registry.get(session.agentType)
    try {
      // A prompt typed in the terminal leaves the status as it was.
      if (adapter?.interrupt && (session.status === 'running' || await adapter.atWork?.(handle))) {
        const { lines } = await readJsonlFrom(session.jsonlPath, 0).catch(() => ({ lines: [] }))
        goesOn = await adapter.interrupt(handle, lines.map(promptOf).filter((p) => p !== null).at(-1) ?? null, goesOn)
      } else {
        const tmux = await import('../adapters/tmux.js')
        await tmux.sendKeys(handle.tmuxName, 'Escape')
      }
    } catch { /* ignore */ }

    if (goesOn) return session
    // The next prompt came in meanwhile, and the session runs on for that.
    if (watcher && this.turnWatchers.has(uuid) && this.turnWatchers.get(uuid) !== watcher) return session

    // Interrupted turns write '[Request interrupted by user]' but NO
    // `turn_duration` event, so the tailer/safety-net won't auto-transition.
    // Proactively flip running → busy/idle here since we know the user chose
    // to stop. Close any active watcher for cleanliness.
    if (session.status === 'running') {
      const w = this.turnWatchers.get(uuid)
      if (w) {
        w.close()
        this.turnWatchers.delete(uuid)
      }
      const nextStatus = await this.restStatus(session)
      if (this.turnWatchers.has(uuid)) return session
      // The transcript may have told the watcher already.
      return this.transition(uuid, nextStatus)
        .catch(async () => await readJson<SessionMetadata | null>(this.sessionPath(uuid), null) ?? session)
    }
    return session
  }

  /**
   * Tail the JSONL for one `system.turn_duration` event and auto-transition to
   * `awaiting_input`. Fire-and-forget; watcher closes itself once triggered.
   * Default starts at current file size (only new events). Pass `from: 0` to
   * replay from the beginning — used on resume to catch an already-ended turn.
   * `turn` says what is going on there. `prompt` is what was just sent to a
   * session at rest: a command may not lead to a turn at all.
   */
  private watchForTurnEnd(uuid: string, jsonlPath: string, opts?: { from?: number; turn?: TurnTracker; prompt?: string }): void {
    // Close any prior watcher for this session first
    const prior = this.turnWatchers.get(uuid)
    if (prior) {
      prior.close()
      this.turnWatchers.delete(uuid)
    }

    const from = opts?.from ?? transcriptSize(jsonlPath)
    const tailer = new TranscriptTailer(uuid, jsonlPath, this.dataDir, {
      startOffset: from,
      persistOffset: false,
    })
    this.turnWatchers.set(uuid, tailer)
    // Anything but a command starts a turn. Don't take the last words of a
    // dialog that was closed for it as the end.
    const command = opts?.prompt?.trimStart().startsWith('/')
    const turn = opts?.turn ?? new TurnTracker(opts?.prompt !== undefined && !command)

    // Track the last assistant text so we can heuristically decide whether the
    // agent asked a question (→ needs_input) or the turn just ended (→ idle).
    let lastAssistantText = ''
    let finishing = false
    let silence: ReturnType<typeof setTimeout> | undefined
    // Set to `needs_input` because a dialog holds up the queue.
    let heldUp = false

    const current = () => this.turnWatchers.get(uuid) === tailer

    const finish = async () => {
      // Whatever comes in meanwhile, it is the state at the end that counts.
      if (finishing) return
      finishing = true
      try {
        const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        let next: SessionStatus = 'idle'
        if (textAsksQuestion(lastAssistantText)) next = 'needs_input'
        // Check for background descendants before choosing idle vs busy.
        // Only probe tmux sessions (headless has no pane to walk).
        else if (session) next = await this.restStatus(session)
        // The next prompt came in, here or with a watcher of its own.
        if (!current() || turn.open || turn.pending) return
        // Only transition if it's a legal move from current state.
        if (session && ['running', 'idle', 'needs_input'].includes(session.status) && ALLOWED_TRANSITIONS[session.status].includes(next)) {
          await this.transition(uuid, next).catch(() => {})
        }
        tailer.close()
        if (current()) this.turnWatchers.delete(uuid)
      } finally {
        finishing = false
      }
    }

    // A turn is over and another should follow, but the transcript can't be
    // relied on to say so if that is not to be: the prompt was a command that
    // only opened a dialog, or a dialog keeps the queue waiting.
    let last: string | undefined
    let news = 0
    const look = (said?: string) => {
      last = said ?? last
      clearTimeout(silence)
      if (last === undefined && (turn.open || !turn.pending)) return
      silence = setTimeout(async () => {
        const at = news
        const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (!current() || !session) return
        const adapter = this.registry.getOrThrow(session.agentType)
        const handle = handleFor(session)
        const dialog = await adapter.dialogOpen?.(handle).catch(() => false) ?? false
        const working = !dialog && (await adapter.atWork?.(handle).catch(() => false) ?? false)
        if (!current()) return
        if (news !== at) return look()
        if (dialog && !heldUp && !turn.open) {
          heldUp = true
          await this.transition(uuid, 'needs_input').catch(() => {})
        }
        if (dialog || working) {
          last = undefined
          return look()
        }
        if (last !== undefined) lastAssistantText = last
        turn.cut()
        turn.forget()
        await finish()
      }, last === undefined ? QUEUE_SILENCE_MS : 0)
      silence.unref()
    }
    this.turnWatches.set(tailer, { from, start: turn.copy(), now: turn, look })
    look()
    if (command) void this.watchForDialog(uuid, tailer, turn)

    tailer.on('event', async (ev: { event: unknown }) => {
      const obj = ev.event as {
        type?: string
        message?: { content?: Array<{ type?: string; text?: string }> }
      } | null
      if (!obj) return
      const ended = turn.feed(obj)
      news++
      look()

      // Buffer the most recent assistant text block seen in this stream.
      if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        for (const b of obj.message!.content!) {
          if (b.type === 'text' && b.text) lastAssistantText = b.text
        }
      }

      if (heldUp && turn.open) {
        heldUp = false
        await this.transition(uuid, 'running').catch(() => {})
      }
      if (ended) await finish()
    })

    tailer.start().catch(() => {
      if (current()) this.turnWatchers.delete(uuid)
    })
  }

  /**
   * Mark a session as succeeded — user says "task done". Kills the tmux
   * session to free resources, then transitions to `succeeded` (terminal,
   * read-only). Session file + transcript stay for review.
   */
  async archive(uuid: string): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    // Sleeping sessions can also be archived — no tmux to kill, straight
    // path to 'succeeded'. The state machine already allows sleeping →
    // succeeded; this guard was the only thing rejecting the flow.
    const ARCHIVABLE: SessionStatus[] = ['needs_input', 'idle', 'busy', 'waiting', 'running', 'sleeping']
    if (!ARCHIVABLE.includes(session.status)) {
      throw new Error(`Cannot archive session in ${session.status} state`)
    }

    // Close watcher
    const watcher = this.turnWatchers.get(uuid)
    if (watcher) {
      watcher.close()
      this.turnWatchers.delete(uuid)
    }

    // Kill tmux — session archived means we don't need the process anymore
    const adapter = this.registry.getOrThrow(session.agentType)
    await adapter.kill(handleFor(session)).catch(() => { /* tmux may already be gone */ })

    // Direct terminal transition. Every allowed pre-state (idle,
    // needs_input, running, sleeping) goes straight to 'succeeded'.
    await this.withLock(`state:${uuid}`, async () => {
      const fresh = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      // On until switched off or archived; a later reopen starts without it.
      if (fresh?.remoteControl) await writeJson(this.sessionPath(uuid), { ...fresh, remoteControl: null, remoteSessionId: null })
    })
    const succeeded = await this.transition(uuid, 'succeeded')

    // Terminal-report callback: if this session had a parent, deliver a
    // sanitized summary to the parent's input (tycho-style). Fire-and-forget.
    if (session.parentSessionId) {
      this.deliverTerminalReport(session.parentSessionId, session).catch((err) =>
        console.warn(`[session-manager] terminal-report to parent failed: ${(err as Error).message}`),
      )
    }
    return succeeded
  }

  /** Read last assistant text from a session's JSONL (best-effort summary). */
  private async readLastAssistantText(jsonlPath: string): Promise<string> {
    try {
      const { readFile } = await import('node:fs/promises')
      const raw = await readFile(jsonlPath, 'utf8')
      let last = ''
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line) as {
            type?: string
            message?: { content?: Array<{ type?: string; text?: string }> }
          }
          if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
            for (const b of o.message!.content!) {
              if (b.type === 'text' && b.text) last = b.text
            }
          }
        } catch { /* skip */ }
      }
      return last
    } catch { return '' }
  }

  /**
   * Deliver a terminal report to the parent session — sanitized summary
   * queued as a user turn. Uses sendInput which handles all statuses.
   */
  private async deliverTerminalReport(parentId: string, child: SessionMetadata): Promise<void> {
    const parent = await readJson<SessionMetadata | null>(this.sessionPath(parentId), null)
    if (!parent) return
    // Only deliver if parent is alive (not terminal).
    const TERMINAL: SessionStatus[] = ['succeeded', 'failed', 'killed']
    if (TERMINAL.includes(parent.status)) return

    const summary = (await this.readLastAssistantText(child.jsonlPath)).slice(0, 800)
    const report = [
      `[Child session ${child.id.slice(0, 8)} archived — status: ${child.status}]`,
      child.initialPrompt ? `Original prompt: ${child.initialPrompt.slice(0, 200)}` : '',
      summary ? `Final response: ${summary}` : '(no assistant output)',
    ].filter(Boolean).join('\n')

    await this.sendInput(parentId, report).catch(() => { /* parent might be busy */ })
  }

  /**
   * Move a session to `newStatus`, validating the edge and updating the
   * derived timestamps.
   *
   * Serialised per session on its own lock key. A transition is a
   * read-modify-write, and several of them run concurrently by design — a
   * fire-and-forget completion finishing a turn while the user presses Kill
   * is the everyday case. Unlocked, the two interleave and the later write
   * wins with a status computed from a record that has since changed: a
   * killed session comes back as `running`, behind a process that is already
   * reaped, and every subsequent action on it is refused.
   *
   * The key is deliberately NOT the coarse `uuid:` lock that reopen, respawn,
   * clone and kill hold — those call transition from inside their critical
   * sections, and `withLock` is not reentrant. A separate key makes each
   * individual transition atomic without any of them being able to deadlock
   * on themselves, and the ALLOWED_TRANSITIONS check then runs against a
   * record nobody can change underneath it. A losing racer throws
   * InvalidTransitionError instead of silently overwriting, which is what
   * callers already expect.
   */
  async transition(uuid: string, newStatus: SessionStatus): Promise<SessionMetadata> {
    return this.withLock(`state:${uuid}`, () => this._transitionUnlocked(uuid, newStatus))
  }

  private async _transitionUnlocked(uuid: string, newStatus: SessionStatus): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    const allowed = ALLOWED_TRANSITIONS[session.status]
    if (!allowed.includes(newStatus)) {
      throw new InvalidTransitionError(session.status, newStatus)
    }

    const terminal: SessionStatus[] = ['succeeded', 'failed', 'killed']
    const now = new Date().toISOString()
    // Track idleSince: set when entering an idle-ish state, clear when leaving.
    // `busy` does NOT count as idle — the session is still doing work.
    let nextIdleSince: string | null | undefined = session.idleSince ?? null
    if (IDLE_STATES.includes(newStatus) && !IDLE_STATES.includes(session.status)) {
      nextIdleSince = now
    } else if (!IDLE_STATES.includes(newStatus)) {
      nextIdleSince = null
    }
    const updated: SessionMetadata = {
      ...session,
      status: newStatus,
      endedAt: terminal.includes(newStatus) ? now : session.endedAt,
      idleSince: nextIdleSince,
      lastActivityAt: now,
    }

    await writeJson(this.sessionPath(uuid), updated)
    if (newStatus !== 'idle') this.busyCapped.delete(uuid)

    // Sweeper arming based on target state. Both modes are armed — for tmux
    // the sweep releases a window, for headless it is symbolic (see
    // armIdleSweeper). `needs_input` arms nothing and disarms what is already
    // armed: it is waiting on a person, not ageing out (SWEEPABLE_IDLE_STATES).
    // `busy` has its own poller — no idle sweeper.
    if (SWEEPABLE_IDLE_STATES.includes(newStatus)) {
      this.clearBusyPoller(uuid)
      this.armIdleSweeper(uuid)
    } else if (BUSY_STATES.includes(newStatus)) {
      this.clearIdleSweeper(uuid)
      // Arm busy poller if not already running. busySince = now.
      if (!this.busyPollers.has(uuid)) {
        this.armBusyPoll(uuid, session.tmuxName, Date.now())
      }
    } else {
      this.clearIdleSweeper(uuid)
      this.clearBusyPoller(uuid)
    }

    // A switch flipped mid-turn has been waiting for this. Not awaited: the
    // relaunch takes the state lock this method runs under.
    if (REST_STATES.includes(newStatus) && updated.remoteControl !== undefined) {
      this.applyRemote(uuid).catch((err: unknown) => {
        console.warn(`[session-manager] remote control change failed for ${uuid}: ${(err as Error).message}`)
      })
    }

    return updated
  }

  // ── Idle sweeper (warm-shutdown after inactivity) ─────────────────

  /** Arm a per-session warm-shutdown timer. No-op when idleTimeoutMs = 0.
   *
   *  Armed for BOTH modes, but the two sleeps mean different things.
   *
   *  For tmux, warm-shutdown exists to release a window an idle session is
   *  still holding — the sleep is what frees the resource.
   *
   *  A headless session between turns holds nothing: the child exited when
   *  the turn ended. Its sleep is therefore symbolic — the record moves to
   *  `sleeping` and nothing at all is released. It is armed anyway because
   *  `sleeping` also carries meaning to the person reading the dashboard:
   *  "nobody has touched this in a while". Leaving headless permanently
   *  `idle` made a session abandoned for a day look identical to one that
   *  finished a turn a second ago, and left the idle list growing without
   *  bound. Waking is correspondingly free — see sendHeadlessTurn. */
  private armIdleSweeper(uuid: string): void {
    if (this.idleTimeoutMs <= 0) return
    // Cancel any existing timer so we don't accumulate.
    this.clearIdleSweeper(uuid)
    const t = setTimeout(() => {
      this.warmShutdown(uuid).catch((err) => {
        console.warn(`[session-manager] warmShutdown ${uuid.slice(0, 8)} failed: ${(err as Error).message}`)
      })
    }, this.idleTimeoutMs)
    // Node timers hold the event loop open — unref so the process can exit
    // cleanly on shutdown without waiting for them.
    if (typeof t.unref === 'function') t.unref()
    this.idleSweepers.set(uuid, t)
  }

  private clearIdleSweeper(uuid: string): void {
    const t = this.idleSweepers.get(uuid)
    if (t) {
      clearTimeout(t)
      this.idleSweepers.delete(uuid)
    }
  }

  // ── Busy-state process-tree probe ─────────────────────────────────────

  /**
   * Whether a pane has background commands running, and which.
   *
   * `settle` looks a second time and counts only what is still there: right
   * after a turn, hooks and the status line are often at work too.
   *
   * Returns { hasBg: false, samples: [] } gracefully on any error (e.g.
   * tmux pane gone, ps unavailable).
   */
  async probePaneDescendants(tmuxName: string, agentType: AgentType, settle = false): Promise<{ hasBg: boolean; samples: string[] }> {
    try {
      const { stdout } = await execFile('tmux', ['list-panes', '-t', tmuxName, '-F', '#{pane_pid}'], { timeout: 3_000 })
      const panePid = parseInt(stdout.trim(), 10)
      if (!panePid) return { hasBg: false, samples: [] }
      const look = async () => (agentType === 'claude' ? claudeCommands : unknownDescendants)(await listProcesses(), panePid)
      let found = await look()
      if (settle && found.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.busySettleMs))
        const still = new Set((await look()).map((p) => p.pid))
        found = found.filter((p) => still.has(p.pid))
      }
      return { hasBg: found.length > 0, samples: found.slice(0, 10).map((p) => p.name) }
    } catch {
      return { hasBg: false, samples: [] }
    }
  }

  /** What a session comes to rest in once its turn is over. */
  private async restStatus(session: SessionMetadata): Promise<'idle' | 'busy'> {
    // Headless has no pane to look at. `settle`, because a hook of the turn may
    // still be on its way out.
    if (!resolveUseTmux(session.useTmux)) return 'idle'
    const { hasBg } = await this.probePaneDescendants(session.tmuxName, session.agentType, true)
    return hasBg ? 'busy' : 'idle'
  }

  /** Whether Claude is in a turn that nobody sent, as it starts one when a
   *  background command is done. Nothing reports those. */
  private async goesOnByItself(session: SessionMetadata): Promise<boolean> {
    if (session.agentType !== 'claude') return false
    return await this.registry.getOrThrow('claude').atWork?.(handleFor(session)).catch(() => false) ?? false
  }

  /** From `idle` only: a prompt may have come in since we looked. */
  private async showBusy(session: SessionMetadata): Promise<void> {
    await this.withLock(`state:${session.id}`, async () => {
      const now = await readJson<SessionMetadata | null>(this.sessionPath(session.id), null)
      if (now?.status === 'idle' && now.tmuxName === session.tmuxName) await this._transitionUnlocked(session.id, 'busy')
    })
  }

  /**
   * Put idle Claude sessions with background commands back to `busy`. Claude
   * goes on by itself when one is done, and may start the next at any time.
   */
  private async sweepIdlePanes(): Promise<void> {
    await Promise.all((await this.list()).map(async (s) => {
      if (s.status !== 'idle' || s.agentType !== 'claude' || this.busyCapped.has(s.id)) return
      if (await this.restStatus(s) === 'busy') await this.showBusy(s)
    }))
  }

  // ── Busy poller (poll process tree while in 'busy' state) ─────────────

  private armBusyPoll(uuid: string, tmuxName: string, busySince: number): void {
    this.clearBusyPoller(uuid)
    const t = setTimeout(() => {
      this._doBusyPollTick(uuid, tmuxName, busySince).catch((err) => {
        console.warn(`[session-manager] busyPoll ${uuid.slice(0, 8)} failed: ${(err as Error).message}`)
      })
    }, this.busyPollMs)
    if (typeof t.unref === 'function') t.unref()
    this.busyPollers.set(uuid, t)
  }

  private clearBusyPoller(uuid: string): void {
    const t = this.busyPollers.get(uuid)
    if (t) {
      clearTimeout(t)
      this.busyPollers.delete(uuid)
    }
  }

  private async _doBusyPollTick(uuid: string, tmuxName: string, busySince: number): Promise<void> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session || !BUSY_STATES.includes(session.status)) return

    // Guardrail: busy too long → force idle, which lets the sweeper have it.
    // Not for one that stays awake: `idle` would only be untrue there.
    if (!this.staysAwake(session) && Date.now() - busySince >= this.busyMaxAgeMs) {
      console.warn(
        `[session-manager] busy-cap: session ${uuid.slice(0, 8)} exceeded busyMaxAgeMs (${this.busyMaxAgeMs}ms), forcing → idle`,
      )
      this.busyCapped.add(uuid)
      await this.transition(uuid, 'idle').catch(() => {})
      return
    }

    const { hasBg, samples } = await this.probePaneDescendants(tmuxName, session.agentType, true)
    // Between two commands, when one is done and Claude has yet to start the
    // next.
    const goesOn = !hasBg && await this.goesOnByItself(session)
    // That can take a moment: a prompt may have come in.
    const now = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!now || !BUSY_STATES.includes(now.status)) return
    if (!hasBg && !goesOn) {
      console.info(
        `[session-manager] busyPoll ${uuid.slice(0, 8)}: process tree clean → idle`,
      )
      await this.transition(uuid, 'idle').catch(() => {})
    } else {
      console.info(
        `[session-manager] busyPoll ${uuid.slice(0, 8)}: still busy [${goesOn ? 'at work' : samples.slice(0, 3).join(', ')}]`,
      )
      this.armBusyPoll(uuid, tmuxName, busySince)
    }
  }

  /**
   * Transition the session to 'sleeping', releasing whatever it was holding.
   * Called by the idle timer and by the safety-net sweep. Idempotent — a
   * session already sleeping (or terminal) is a no-op.
   *
   * How much is released depends on the mode, and for headless the answer is
   * "nothing":
   *
   *  - tmux: kill the window, close the dangling turn watcher, then sleep.
   *    The window is the whole point of the sweep.
   *  - headless: sleep and nothing else. The child exited when the turn
   *    ended, `tmuxName` is a spent synthetic handle, and there is no turn
   *    watcher (headless emits no turn_duration). A kill here would aim at
   *    an already-reaped pid; the sleep is a record change only.
   */
  async warmShutdown(uuid: string): Promise<void> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) return
    if (!SWEEPABLE_IDLE_STATES.includes(session.status)) return
    // keepAwake: never warm-shutdown this session.
    if (this.staysAwake(session)) return
    if (!resolveUseTmux(session.useTmux)) {
      // Symbolic sleep: record only, nothing to release.
      //
      // Re-checked under the state lock rather than trusting the read above.
      // Waking is free, so a send can start the next turn in the gap between
      // that read and this write — and landing `sleeping` on top of a
      // `running` record would strand the session behind a live child that
      // nothing is left to reconcile.
      await this.withLock(`state:${uuid}`, async () => {
        const fresh = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (!fresh || !SWEEPABLE_IDLE_STATES.includes(fresh.status)) return
        await this._transitionUnlocked(uuid, 'sleeping')
      }).catch(() => { /* race with kill */ })
      return
    }
    // Killing the window would end what still runs in it.
    if (session.agentType === 'claude' && !this.busyCapped.has(uuid)) {
      if (await this.restStatus(session) === 'busy' || await this.goesOnByItself(session)) return this.showBusy(session)
      const now = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
      if (!now || !SWEEPABLE_IDLE_STATES.includes(now.status) || now.tmuxName !== session.tmuxName || this.staysAwake(now)) return
    }
    const adapter = this.registry.getOrThrow(session.agentType)
    await adapter.kill(handleFor(session)).catch(() => { /* tmux may already be dead */ })
    // Close any dangling watcher.
    const w = this.turnWatchers.get(uuid)
    if (w) { w.close(); this.turnWatchers.delete(uuid) }
    await this.transition(uuid, 'sleeping').catch(() => { /* race with kill */ })
  }

  /** Called from server boot — reconcile in-memory timers with disk state. */
  async resumeIdleSweepers(): Promise<void> {
    // Boot is the likeliest moment to find a zombie: an unclean shutdown
    // strands whatever was mid-turn, and the record outlives the process. Do
    // it once here rather than making the fleet wait out a sweep interval.
    await this.sweepZombies().catch(() => {})
    // The interval is armed before the idle-timeout guard below, because the
    // sweep it drives now does two jobs: warm-shutdown of idle orphans, which
    // is what the timeout configures, and zombie recovery, which is not — a
    // session stranded `running` behind no process should be reclaimed
    // whether or not the deployment wants warm shutdowns at all.
    if (!this.safetyNetSweep) {
      this.safetyNetSweep = setInterval(() => {
        this.sweepOrphans().catch(() => {})
      }, 10 * 60 * 1000)
      if (typeof this.safetyNetSweep.unref === 'function') this.safetyNetSweep.unref()
    }
    if (!this.idlePaneSweep) {
      this.idlePaneSweep = setInterval(() => {
        this.sweepIdlePanes().catch(() => {})
      }, this.busyPollMs)
      if (typeof this.idlePaneSweep.unref === 'function') this.idlePaneSweep.unref()
    }
    const sessions = await this.list()
    const now = Date.now()

    // Resume busy pollers for sessions stuck in 'busy' across a server restart.
    for (const s of sessions) {
      if (!BUSY_STATES.includes(s.status)) continue
      // busySince approximated as lastActivityAt (the moment we entered busy).
      const busySince = s.lastActivityAt ? Date.parse(s.lastActivityAt) : now
      this.armBusyPoll(s.id, s.tmuxName, busySince)
    }

    if (this.idleTimeoutMs <= 0) return
    for (const s of sessions) {
      if (!SWEEPABLE_IDLE_STATES.includes(s.status)) continue
      if (this.staysAwake(s)) continue
      // Both modes — a headless session sleeps symbolically (armIdleSweeper).
      const since = s.idleSince ? Date.parse(s.idleSince) : Date.parse(s.endedAt ?? s.startedAt)
      const idleFor = now - since
      if (idleFor >= this.idleTimeoutMs) {
        // Already past threshold — warm-shutdown immediately.
        this.warmShutdown(s.id).catch(() => {})
      } else {
        // Arm a shortened timer for the remaining time.
        const remaining = this.idleTimeoutMs - idleFor
        this.clearIdleSweeper(s.id)
        const t = setTimeout(() => {
          this.warmShutdown(s.id).catch(() => {})
        }, remaining)
        if (typeof t.unref === 'function') t.unref()
        this.idleSweepers.set(s.id, t)
      }
    }
    // AskUserQuestion pane sweep — every 20s scan tmux panes of running
    // claude sessions for the interactive selector modal and flip to
    // needs_input when detected. Current Claude buffers tool_use/turn_duration
    // until the modal is answered, so JSONL-based reconciliation alone can't
    // see the pending question.
    if (!this.askUserSweep) {
      this.askUserSweep = setInterval(() => {
        this.sweepAskUserPrompts().catch(() => {})
      }, 20 * 1000)
      if (typeof this.askUserSweep.unref === 'function') this.askUserSweep.unref()
    }
  }

  /**
   * Scan tmux panes of `running` / `needs_input` claude sessions for an
   * interactive selector modal — AskUserQuestion, permission approval, etc.
   * When found: transition to `needs_input` AND capture the prompt into
   * session.pendingPrompt so the dashboard can render an approval banner.
   * Codex uses a different approval model and is skipped. Best-effort —
   * pane capture failures are silent.
   */
  private async sweepAskUserPrompts(): Promise<void> {
    const sessions = await this.list()
    const tmux = await import('../adapters/tmux.js')
    for (const s of sessions) {
      // Also scan needs_input so we can clear pendingPrompt when the modal
      // is dismissed externally (user hit Escape in tmux, another agent
      // answered, etc.).
      if (s.status !== 'running' && s.status !== 'needs_input') continue
      // Scan BOTH claude and codex. Codex spawns with --ask-for-approval never
      // so approval modals should not appear, but the first-workspace trust
      // prompt (auto-dismissed by the adapter) and future codex TUI modals
      // can still surface. The parser regex (↑/↓ to navigate + Enter to
      // select) is a universal TUI convention and matches both harnesses'
      // selector shape when it does appear. Opencode is not scanned yet.
      if (s.agentType !== 'claude' && s.agentType !== 'codex') continue
      // Headless has no pane to capture — its `tmuxName` is a synthetic
      // handle key, so capturePane would just fail into the catch below on
      // every tick. Its needs_input comes from the structured inquiry.
      if (!resolveUseTmux(s.useTmux)) continue
      if (!s.tmuxName) continue
      try {
        const pane = await tmux.capturePane(s.tmuxName)
        // Three modal families, most specific first. `parseSelectorModal`
        // reads the ☐ + "↑/↓ to navigate" shape, `parseMcpToolModal` the
        // "About the <server> — <Tool> Tool:" shape, and
        // `parseNativeToolModal` the plain Bash/WebFetch approval that
        // matches neither (NF20). All three expose as PendingPromptBanner.
        const prompt =
          parseSelectorModal(pane) ?? parseMcpToolModal(pane) ?? parseNativeToolModal(pane)
        if (prompt) {
          if (s.status === 'running') {
            await this.reconcilePendingUserQuestion(s.id).catch(() => {})
          }
          await this.setPendingPrompt(s.id, prompt).catch(() => {})
        } else if (s.pendingPrompt) {
          // Modal gone but stale prompt on record — clear it
          await this.setPendingPrompt(s.id, null).catch(() => {})
        }
      } catch { /* pane may be gone if tmux was killed between list & capture */ }
    }
  }

  /** Merge (or clear) the pendingPrompt field on a session record. Only
   *  writes when the payload actually differs — avoids rewriting the file
   *  on every 20s sweep tick when nothing changed. */
  async setPendingPrompt(uuid: string, prompt: import('@agent-hq-orchestron/shared').PendingPrompt | null): Promise<void> {
    return this.withLock(`state:${uuid}`, () => this._setPendingPromptUnlocked(uuid, prompt))
  }

  private async _setPendingPromptUnlocked(uuid: string, prompt: import('@agent-hq-orchestron/shared').PendingPrompt | null): Promise<void> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) return
    const cur = session.pendingPrompt
    // Compare by shape ignoring capturedAt so a re-scan of the same modal
    // doesn't churn the record.
    const same =
      (cur == null && prompt == null) ||
      (!!cur && !!prompt &&
        cur.kind === prompt.kind &&
        cur.title === prompt.title &&
        (cur.detail ?? '') === (prompt.detail ?? '') &&
        cur.options.length === prompt.options.length &&
        cur.options.every((o, i) => o === prompt.options[i]))
    if (same) return
    await writeJson(this.sessionPath(uuid), { ...session, pendingPrompt: prompt })
  }

  /** Answer a pending selector modal by index (1-based, matching how the
   *  options are numbered in the TUI). Sends `Down`×(index-1) + `Enter` to
   *  the tmux pane. Also clears `pendingPrompt` optimistically so the UI
   *  banner disappears before the next sweep tick. */
  async answerPendingPrompt(uuid: string, index: number): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)
    if (!session.pendingPrompt) throw new Error(`No pending prompt for session ${uuid}`)
    const total = session.pendingPrompt.options.length
    if (!Number.isInteger(index) || index < 1 || index > total) {
      throw new Error(`Invalid choice ${index} — must be 1..${total}`)
    }
    const tmux = await import('../adapters/tmux.js')
    const keys: string[] = []
    for (let i = 1; i < index; i++) keys.push('Down')
    keys.push('Enter')
    await tmux.sendKeySequence(session.tmuxName, keys)
    await this.setPendingPrompt(uuid, null)
    const after = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    return after ?? session
  }

  /** Patch the model/effort/useTmux fields on a session record. Restricted to
   *  states where the tmux is NOT live (terminal or sleeping) — active
   *  sessions have claude already bound to a specific model, so metadata
   *  edits alone wouldn't take effect until a Respawn/wake anyway.
   *  Empty string clears the override so the session falls back to the
   *  project default; `undefined` leaves the field untouched.
   *
   *  `useTmux` is gated one notch tighter than model/effort — see the comment
   *  at its assignment below. */
  async updateMetadata(
    uuid: string,
    patch: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel | ''; useTmux?: boolean; keepAwake?: boolean },
  ): Promise<SessionMetadata> {
    // The state lock, because this rewrites the whole record: without it an
    // edit racing a status change or a rename puts the old value back.
    return this.withLock(`state:${uuid}`, () => this._updateMetadataUnlocked(uuid, patch))
  }

  private async _updateMetadataUnlocked(
    uuid: string,
    patch: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel | ''; useTmux?: boolean; keepAwake?: boolean },
  ): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)
    // Editable whenever no live process is bound to the current values.
    // For tmux that means terminal or sleeping — an idle tmux session still
    // has a claude bound to its model, so an edit there would silently not
    // take effect until the next spawn.
    //
    // A headless session between turns has no process at all: `idle` and
    // `needs_input` are its resting states and the next turn re-reads the
    // record from scratch. Editing there is both safe and the only moment a
    // multi-turn headless session is ever editable, so it is allowed.
    const EDITABLE: SessionStatus[] = ['succeeded', 'killed', 'failed', 'sleeping']
    const HEADLESS_AT_REST: SessionStatus[] = ['idle', 'needs_input']
    const headlessAtRest =
      !resolveUseTmux(session.useTmux) && HEADLESS_AT_REST.includes(session.status)
    // keepAwake is always patchable regardless of state (it just flips a flag).
    const keepAwakeOnlyPatch = patch.keepAwake !== undefined &&
      patch.model === undefined && patch.effort === undefined && patch.useTmux === undefined
    if (!EDITABLE.includes(session.status) && !headlessAtRest && !keepAwakeOnlyPatch) {
      throw new Error(
        `Cannot edit metadata on active session (status: ${session.status}). ` +
        `Kill it or let it sleep first — metadata edits only apply on next spawn.`,
      )
    }
    const next: SessionMetadata = { ...session }
    if (patch.model !== undefined) {
      next.model = patch.model === '' ? undefined : patch.model
    }
    if (patch.effort !== undefined) {
      next.effort = patch.effort === '' ? undefined : patch.effort
    }
    if (patch.keepAwake !== undefined) {
      next.keepAwake = patch.keepAwake
    }
    // Stored as an explicit boolean (never cleared back to undefined) so the
    // next spawn reads an unambiguous value.
    //
    // Narrower than the model/effort gate above: mode is editable only from a
    // TERMINAL or `sleeping` record, never from an at-rest headless one. Both
    // pass the EDITABLE check, but only the terminal record actually goes
    // through a spawn before its mode is read again. A headless session at
    // `idle` / `needs_input` has its next turn delivered by sendInput, which
    // branches on `useTmux` and — reading `true` — takes the tmux path against
    // a record whose `tmuxName` is a spent headless handle. Nothing is
    // listening on it, waitTuiReady swallows its own failure, and the session
    // transitions to `running` behind no process at all: a zombie that never
    // lands. Cross-mode change belongs to Reopen / Fork / Respawn, which do
    // spawn and therefore make the new mode real.
    //
    // A headless `sleeping` record is refused for the same reason, arrived at
    // from the other side. Its sleep released nothing, so it is not the
    // terminal-record case the paragraph above allows: waking it takes no
    // spawn either, and flipping it to tmux would send the next send down the
    // cold-start branch to resume a transcript the TUI never created. That
    // cross-mode resume is exactly what Reopen/Fork already refuse.
    if (patch.useTmux !== undefined) {
      const TERMINAL: SessionStatus[] = ['succeeded', 'killed', 'failed']
      if (!resolveUseTmux(session.useTmux) && !TERMINAL.includes(session.status)) {
        throw new Error(
          `Cannot change mode from metadata edit at ${session.status}. ` +
          `Use Reopen/Fork/Respawn dialog for mode change.`,
        )
      }
      next.useTmux = patch.useTmux
    }
    await writeJson(this.sessionPath(uuid), next)

    // Reconcile idle/busy lifecycle timers when keepAwake flips. The timers
    // were skipped on the original state transition while the flag was on,
    // so turning it off has to re-arm them explicitly — and if the session
    // has already been sitting past the idle timeout the whole time, fire
    // warmShutdown now instead of waiting another full window.
    if (patch.keepAwake !== undefined) this.rearmIdleTimers(next)

    return next
  }

  private rearmIdleTimers(session: SessionMetadata): void {
    const uuid = session.id
    if (this.staysAwake(session)) {
      this.clearIdleSweeper(uuid)
    } else if (SWEEPABLE_IDLE_STATES.includes(session.status) && this.idleTimeoutMs > 0) {
      const since = session.idleSince ? Date.parse(session.idleSince) : Date.parse(session.endedAt ?? session.startedAt)
      if (Date.now() - since >= this.idleTimeoutMs) {
        this.warmShutdown(uuid).catch((err) => {
          console.warn(`[session-manager] warmShutdown ${uuid.slice(0, 8)} after keepAwake=off failed: ${(err as Error).message}`)
        })
      } else {
        this.armIdleSweeper(uuid)
      }
    }
    if (BUSY_STATES.includes(session.status) && !this.busyPollers.has(uuid)) {
      this.armBusyPoll(uuid, session.tmuxName, session.lastActivityAt ? Date.parse(session.lastActivityAt) : Date.now())
    }
  }

  /**
   * Reclaim sessions stranded `running` behind a tmux window that does not
   * exist.
   *
   * The signature is a tmux-mode record with no `tmuxName` at all. Every path
   * that puts a tmux session into `running` persists the handle first, so a
   * live one always carries a name — an empty one means the record was
   * switched into tmux mode while it held nothing but a spent headless
   * handle, and then asked to take a turn. That is the shape the metadata
   * mode lock now prevents, but records written before the lock existed are
   * already on disk, and a mode change is not the only way to lose a handle.
   *
   * Nothing is coming to land these: the tmux turn watcher keys off a JSONL
   * that is never written, and there is no child process whose exit could
   * reconcile them. Left alone they sit `running` forever, holding a slot in
   * the concurrency pool and refusing every action that wants a terminal
   * state. `failed` is the honest landing — the turn did not happen — and it
   * restores Respawn as a way out.
   */
  async sweepZombies(sessions?: SessionMetadata[]): Promise<void> {
    for (const s of sessions ?? await this.list()) {
      if (s.status !== 'running') continue
      if (!resolveUseTmux(s.useTmux)) continue   // headless holds no window by design
      if (s.tmuxName) continue
      console.warn(
        `[session-manager] orphaned zombie session detected: ${s.id.slice(0, 8)} ` +
        `is running in tmux mode with no tmux window — landing it in failed`,
      )
      try {
        // failureReason first, then the transition: `transition` re-reads the
        // record, so writing it afterwards would race the write it does.
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(s.id), null)
        if (!rec || rec.status !== 'running' || rec.tmuxName) continue   // moved on since list()
        await writeJson(this.sessionPath(s.id), {
          ...rec,
          failureReason: 'cross-mode transition failed — no tmux window found',
        })
        await this.transition(s.id, 'failed')
      } catch { /* another writer got there first; next sweep re-checks */ }
    }
  }

  private async sweepOrphans(): Promise<void> {
    const sessions = await this.list()
    await this.sweepZombies(sessions)

    // Re-arm any busy pollers that were lost (e.g. from a previous iteration).
    for (const s of sessions) {
      if (!BUSY_STATES.includes(s.status)) continue
      if (this.busyPollers.has(s.id)) continue
      const busySince = s.lastActivityAt ? Date.parse(s.lastActivityAt) : Date.now()
      this.armBusyPoll(s.id, s.tmuxName, busySince)
    }

    if (this.idleTimeoutMs <= 0) return
    const now = Date.now()
    for (const s of sessions) {
      if (!SWEEPABLE_IDLE_STATES.includes(s.status)) continue
      if (this.staysAwake(s)) continue
      if (this.idleSweepers.has(s.id)) continue    // covered by primary timer
      const since = s.idleSince ? Date.parse(s.idleSince) : Date.parse(s.endedAt ?? s.startedAt)
      if (now - since >= this.idleTimeoutMs) {
        console.warn(`[session-manager] safety-net sweep: warm-shutdown orphan ${s.id.slice(0, 8)}`)
        this.warmShutdown(s.id).catch(() => {})
      } else {
        // Re-arm primary timer.
        this.armIdleSweeper(s.id)
      }
    }
  }

  async resume(uuid: string, workspace: string): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    const adapter = this.registry.getOrThrow(session.agentType)
    await adapter.resume(session.claudeSessionUuid, { ...await this.launchFields(session), workspace })
    return session
  }

  /**
   * Reopen a terminal (succeeded/killed/failed) session — bring it back to
   * `idle` state by spawning a fresh tmux + claude with --resume so the same
   * Claude session continues. Same orchestron UUID, same claudeSessionUuid,
   * new tmux name.
   */
  /**
   * Respawn a terminal session IN-PLACE — reuses the same orchestron session
   * id + record, but starts a fresh Claude conversation (new claudeSessionUuid,
   * new tmux, new JSONL). initialPrompt / model / effort / project all
   * preserved. Old Claude JSONL is left on disk untouched (Claude CLI owns
   * that directory).
   *
   * Contrast with reopen(): reopen keeps the same claudeSessionUuid and
   * resumes the prior conversation. Respawn discards the prior conversation
   * and starts over from the initialPrompt.
   */
  async respawn(uuid: string, workspace: string, configDir?: string, fallbackModel?: string, fallbackEffort?: import('@agent-hq-orchestron/shared').EffortLevel, overrides?: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel; useTmux?: boolean }): Promise<SessionMetadata> {
    return this.withLock(`uuid:${uuid}`, () => this._respawnUnlocked(uuid, workspace, configDir, fallbackModel, fallbackEffort, overrides))
  }

  private async _respawnUnlocked(uuid: string, workspace: string, configDir?: string, fallbackModel?: string, fallbackEffort?: import('@agent-hq-orchestron/shared').EffortLevel, overrides?: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel; useTmux?: boolean }): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    const TERMINAL: SessionStatus[] = ['succeeded', 'killed', 'failed']
    if (!TERMINAL.includes(session.status)) {
      throw new Error(`Cannot respawn session in ${session.status} state — only terminal states are supported`)
    }

    // Spawn a fresh Claude conversation. adapter.spawn() generates a new
    // claudeSessionUuid internally + returns handle with new tmuxName + jsonlPath.
    const adapter = this.registry.getOrThrow(session.agentType)
    const mcpConfigPath = await this.ensureSessionMcpConfig(uuid)
    const { effectiveClaudeConfigDir, mangleCwd } = await import('../adapters/claude.js')
    const effectiveConfigDir = session.agentType === 'claude'
      ? effectiveClaudeConfigDir(configDir ?? session.configDir)
      : (configDir ?? session.configDir)
    await this.ensureMemorySymlink(session.agentType, effectiveConfigDir, workspace)
    const effectiveModel = overrides?.model ?? session.model ?? fallbackModel
    const effectiveEffort = overrides?.effort ?? session.effort ?? fallbackEffort
    // Mode: the dialog's checkbox wins, else the session keeps its own.
    // A headless respawn is a real operation again now that the session
    // lands in `idle` and accepts follow-ups, so there is no reason to
    // steer the user anywhere — unless the global headless switch is off,
    // in which case resolveUseTmuxMasked is where an existing headless
    // record gets migrated to tmux. The record's stored `useTmux` is
    // overwritten with the resolved value below, which is the point:
    // respawn genuinely re-spawns, so the session really is tmux now.
    const useTmux = this.resolveUseTmuxMasked(
      overrides?.useTmux ?? session.useTmux, 'respawn', uuid,
    )
    const outputSchemaPath = await this.ensureOutputSchemaPath(useTmux)

    const handle = await adapter.spawn({
      ...await this.launchFields(session),
      projectId: session.projectId,
      agentType: session.agentType,
      initialPrompt: session.initialPrompt,
      workspace,
      configDir: effectiveConfigDir,
      model: effectiveModel,
      effort: effectiveEffort,
      detached: session.detached,
      useTmux,
      mcpConfigPath,
      outputSchemaPath,
    })

    // Transition terminal → spawning first (state machine now allows this),
    // then overwrite the mutable identity fields with the new Claude session.
    await this.transition(uuid, 'spawning')
    const updated: SessionMetadata = {
      ...session,
      status: 'spawning',
      claudeSessionUuid: handle.claudeUuid,
      tmuxName: handle.tmuxName,
      jsonlPath: handle.jsonlPath,
      configDir: effectiveConfigDir,
      cwdSlug: mangleCwd(workspace),
      useTmux,
      model: effectiveModel,
      effort: effectiveEffort,
      endedAt: null,
      idleSince: null,
      finalResponse: null,
      tokenUsage: null,
      costUsd: null,
      failureReason: undefined,
    }
    await writeJson(this.sessionPath(uuid), updated)

    // Kick off the async completion — waitTuiReady → paste → running.
    this.completeSpawn(uuid, adapter, handle, session.initialPrompt, {
      projectId: session.projectId,
      agentType: session.agentType,
      initialPrompt: session.initialPrompt,
      workspace,
      configDir: effectiveConfigDir,
      model: effectiveModel,
      effort: effectiveEffort,
      detached: session.detached,
      useTmux,
    }).catch(async (err: unknown) => {
      const msg = (err as Error).message ?? String(err)
      console.error(`[session-manager] completeSpawn during respawn failed for ${uuid}: ${msg}`)
      try {
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (rec && rec.status !== 'failed') {
          await this.transition(uuid, 'failed').catch(() => {})
        }
      } catch { /* ignore */ }
    })

    return updated
  }

  /** Public wrapper around findLiveHarnessProcess so routes can reuse the
   *  cross-process check without importing the internal helper. */
  async findLiveHarnessProcessPublic(harnessSessionId: string): Promise<{ pid: number; cmd: string } | null> {
    return findLiveHarnessProcess(harnessSessionId)
  }

  /**
   * Adopt an existing harness session (started outside orchestron — e.g. via
   * `claude --resume` in a terminal, or a nafu-bg-claude/claw-bg-claude
   * background job) into a new orchestron session record, so it becomes
   * live-manageable via the dashboard (interrupt, send input, kill, reopen).
   *
   * `useTmux` picks the mode the adopted record runs in from here on, and it
   * is a genuine choice rather than a property of the source: the harness
   * conversation is one transcript store that `-p` and the interactive TUI
   * scan identically, so a session started headless can be adopted into tmux
   * and vice versa (the same cross-mode result Phase 2 measured for reopen).
   * Absent means tmux here, which is what every adopt did before the field
   * existed. The manager has no project record to consult — both the adopt
   * and import routes resolve the destination project's `defaultUseTmux`
   * before calling, so an absent value reaching this far is a caller that
   * bypassed them.
   *
   * Adopting into tmux spawns a fresh window with the harness's native resume
   * flag. Adopting into headless spawns NOTHING — a headless session only
   * exists for the length of a turn, so the record simply lands `idle` and
   * the next send is its first `-p --resume`. Same reasoning as reopening
   * into headless: burning a turn on an empty prompt would accomplish
   * nothing the user asked for.
   *
   * Validation is identical in both modes and blocks creation when:
   * - The harness transcript doesn't exist at the expected path for the
   *   given project's workspace + configDir (usually means the UUID was
   *   started in a different cwd, or was typed wrong).
   * - An active orchestron session already tracks this harness UUID —
   *   spawning a second tmux `--resume` against the same JSONL would race
   *   the writer and corrupt the transcript.
   *
   * Those checks apply to a headless adopt too, even though it starts no
   * process: the race is deferred to the first turn, not avoided. Adopting
   * a UUID some other supervisor is holding would still produce two writers
   * against one transcript the moment the user sends anything.
   *
   * `initialPrompt` is populated from the first user event in the transcript
   * so the dashboard shows something meaningful; the prompt is NOT re-sent
   * to the resumed session (the conversation already has its history).
   */
  async adopt(config: {
    projectId: string
    agentType: import('@agent-hq-orchestron/shared').AgentType
    workspace: string
    configDir?: string
    model?: string
    effort?: import('@agent-hq-orchestron/shared').EffortLevel
    harnessSessionId: string
    /** Mode for the adopted record. `undefined` means tmux — every adopt
     *  predating this field spawned one, and the routes have already
     *  folded in the project default by the time they call. Runs through
     *  the global switch. */
    useTmux?: boolean
    /** Name for the new record, before the instance label is applied. */
    name?: string
  }): Promise<SessionMetadata> {
    return this.withLock(`adopt:${config.harnessSessionId}`, () => this._adoptUnlocked(config))
  }

  private async _adoptUnlocked(config: {
    projectId: string
    agentType: import('@agent-hq-orchestron/shared').AgentType
    workspace: string
    configDir?: string
    model?: string
    effort?: import('@agent-hq-orchestron/shared').EffortLevel
    /** The UUID the harness assigned to the existing conversation the user
     *  wants to bring into orchestron. Matches claudeSessionUuid on the new
     *  record — same field for both harnesses. */
    harnessSessionId: string
    useTmux?: boolean
    name?: string
  }): Promise<SessionMetadata> {
    const active = await this.countActiveSessions()
    if (active >= this.maxConcurrent) throw new PoolFullError(this.maxConcurrent)

    if (config.agentType !== 'claude' && config.agentType !== 'codex') {
      throw new Error(`Adopt is not supported for agent type '${config.agentType}'`)
    }
    if (!config.harnessSessionId || !/^[0-9a-fA-F-]{8,}$/.test(config.harnessSessionId)) {
      throw new Error(`Invalid harness session id: '${config.harnessSessionId}'`)
    }

    // Uniqueness — active session with this claudeSessionUuid means a
    // resume from a second tmux would race the JSONL writer.
    const all = await this.list()
    const ACTIVE: SessionStatus[] = ['spawning', 'waiting', 'running', 'idle', 'needs_input', 'sleeping']
    const dup = all.find((s) => s.claudeSessionUuid === config.harnessSessionId && ACTIVE.includes(s.status))
    if (dup) {
      throw new Error(`Harness session ${config.harnessSessionId.slice(0, 8)} is already adopted by orchestron session ${dup.id.slice(0, 8)} (status: ${dup.status}). Archive or kill it first, or reopen that record instead.`)
    }

    // Cross-process check: even if orchestron has no record, some other
    // supervisor (nafu-bg-claude, a manual `claude --resume` in a terminal,
    // another orchestron instance) may already be resuming this UUID. Two
    // writers on the same JSONL/rollout corrupt the transcript.
    const liveProc = await findLiveHarnessProcess(config.harnessSessionId)
    if (liveProc) {
      throw new Error(`Harness session ${config.harnessSessionId.slice(0, 8)} is currently held by PID ${liveProc.pid} (cmd: ${liveProc.cmd.slice(0, 120)}…). Stop that process first — a second tmux --resume against the same transcript would race the writer and corrupt it.`)
    }

    // Verify the harness has a record of this session on disk / in SQLite.
    // Also read the first user prompt so the dashboard has a title.
    let initialPrompt = ''
    let expectedJsonlPath = ''
    if (config.agentType === 'claude') {
      const { claudeTranscriptPath, effectiveClaudeConfigDir } = await import('../adapters/claude.js')
      const effCfg = effectiveClaudeConfigDir(config.configDir)
      expectedJsonlPath = claudeTranscriptPath(config.workspace, effCfg, config.harnessSessionId)
      const { existsSync } = await import('node:fs')
      if (!existsSync(expectedJsonlPath)) {
        throw new Error(`Claude transcript not found at ${expectedJsonlPath}. Confirm the UUID and that the session was started in this project's workspace (${config.workspace}).`)
      }
      initialPrompt = readFirstUserPromptFromJsonl(expectedJsonlPath) ?? '(adopted claude session — first prompt unknown)'
    } else {
      // codex — check rollout dir first, fall back to thread_history SQLite
      // (interactive TUI sessions don't write rollout files).
      const { findCodexRolloutPath, effectiveCodexHome } = await import('../adapters/codex.js')
      const rolloutPath = await findCodexRolloutPath(config.configDir, config.harnessSessionId)
      if (rolloutPath) {
        expectedJsonlPath = rolloutPath
        // Codex rollout has a totally different JSONL schema than Claude —
        // use the codex-specific parser (skips CLI-injected wrappers like
        // <environment_context> so the returned text is what the user typed).
        initialPrompt = readFirstUserPromptFromCodexRollout(rolloutPath) ?? '(adopted codex session — first prompt unknown)'
      } else {
        const codexHome = effectiveCodexHome(config.configDir)
        const dbPath = path.join(codexHome, 'thread_history_1.sqlite')
        // Verify the thread exists in SQLite (TUI-only sessions never write
        // rollout jsonl). Real schema is thread_items(item_type=..., item_json)
        // — earlier draft used `type='user_input'` which doesn't exist.
        let exists = false
        try {
          const db = new Database(dbPath, { readonly: true, fileMustExist: true })
          const row = db.prepare(
            `SELECT 1 FROM thread_items WHERE thread_id = ? LIMIT 1`,
          ).get(config.harnessSessionId) as { '1': number } | undefined
          db.close()
          exists = !!row
        } catch (err) {
          throw new Error(`Codex session ${config.harnessSessionId} not found in rollout dir (${codexHome}/sessions/...) nor SQLite (${dbPath}): ${(err as Error).message}`)
        }
        if (!exists) {
          throw new Error(`Codex session ${config.harnessSessionId} not found in rollout dir nor SQLite thread_items. Confirm the UUID.`)
        }
        // TUI-only session — extract first userMessage from SQLite.
        initialPrompt = readFirstUserPromptFromCodexSqlite(dbPath, config.harnessSessionId) ?? '(adopted codex TUI-only session — first prompt unknown)'
      }
    }

    const effectiveConfigDir = config.agentType === 'claude'
      ? (await import('../adapters/claude.js')).effectiveClaudeConfigDir(config.configDir)
      : config.configDir
    const effectiveModel = filterModelForHarness(config.model, config.agentType)

    const uuid = crypto.randomUUID()
    return this.withNewName(config.name, uuid, (name) =>
      this.launchAdopt(uuid, name, { ...config, initialPrompt, expectedJsonlPath, effectiveConfigDir, effectiveModel }))
  }

  private async launchAdopt(uuid: string, name: string | undefined, config: {
    projectId: string
    agentType: import('@agent-hq-orchestron/shared').AgentType
    workspace: string
    configDir?: string
    model?: string
    effort?: import('@agent-hq-orchestron/shared').EffortLevel
    harnessSessionId: string
    useTmux?: boolean
    initialPrompt: string
    expectedJsonlPath: string
    effectiveConfigDir?: string
    effectiveModel?: string
  }): Promise<SessionMetadata> {
    const { initialPrompt, expectedJsonlPath, effectiveConfigDir, effectiveModel } = config
    // Through the masked resolver like every other spawn decision, so the
    // global switch reaches adopt too — including the callers that never
    // pass a body, such as the import route.
    const useTmux = this.resolveUseTmuxMasked(config.useTmux, 'adopt', uuid)

    const now = new Date().toISOString()
    const record: SessionMetadata = {
      id: uuid,
      name,
      projectId: config.projectId,
      agentType: config.agentType,
      model: config.model,
      effort: config.effort,
      status: 'spawning',
      parentSessionId: null,
      detached: false,
      claudeSessionUuid: config.harnessSessionId,
      // Filled in from the handle on the tmux path below; a headless record
      // holds no process between turns, so it owns no handle yet.
      tmuxName: '',
      jsonlPath: expectedJsonlPath,
      configDir: effectiveConfigDir,
      initialPrompt,
      finalResponse: null,
      tokenUsage: null,
      costUsd: null,
      startedAt: now,
      endedAt: null,
      lastActivityAt: now,
      // Written explicitly rather than left absent now that it is a choice:
      // an adopt record with no field would read as "predates the toggle".
      useTmux,
      metadata: { adopted: true, adoptedAt: now, adoptedFromUuid: config.harnessSessionId },
    }

    // Headless: nothing to launch. The conversation already exists on disk
    // and a headless session is only alive for the length of a turn, so
    // adopting it means "make this record live and ready for input" — the
    // next send is its first `-p --resume`. Memory symlink and MCP config
    // are regenerated per turn by startHeadlessTurn, so there is nothing to
    // prepare here either. Same shape as reopening into headless.
    if (!useTmux) {
      await writeJson(this.sessionPath(uuid), record)
      return this.transition(uuid, 'idle')
    }

    await this.ensureMemorySymlink(config.agentType, effectiveConfigDir, config.workspace)

    const adapter = this.registry.getOrThrow(config.agentType)
    const mcpConfigPath = await this.ensureSessionMcpConfig(uuid, config.agentType)
    const handle = await adapter.resume(config.harnessSessionId, {
      ...await this.launchFields(record),
      workspace: config.workspace,
      configDir: config.configDir,
      model: effectiveModel,
      effort: config.effort,
      mcpConfigPath,
    })

    const session: SessionMetadata = {
      ...record,
      tmuxName: handle.tmuxName,
      jsonlPath: handle.jsonlPath || expectedJsonlPath,
    }
    await writeJson(this.sessionPath(uuid), session)

    // Same completion path reopen uses — wait TUI ready → transition to idle.
    // We don't re-send the prompt; the resumed conversation has its own
    // history and paste would be interpreted as a new user turn.
    this.completeReopen(uuid, adapter, handle, {
      claudeSessionUuid: config.harnessSessionId,
      workspace: config.workspace,
      configDir: config.configDir,
      model: effectiveModel,
      effort: config.effort,
    }).catch(async (err: unknown) => {
      const msg = (err as Error).message ?? String(err)
      console.error(`[session-manager] adopt completeReopen failed for ${uuid}: ${msg}`)
      try {
        await this.transition(uuid, 'failed').catch(() => {})
        const failed = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (failed) {
          failed.failureReason = msg
          await writeJson(this.sessionPath(uuid), failed)
        }
      } catch { /* ignore */ }
    })

    return session
  }

  async reopen(uuid: string, workspace: string, configDir?: string, fallbackModel?: string, fallbackEffort?: import('@agent-hq-orchestron/shared').EffortLevel, overrides?: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel; useTmux?: boolean }): Promise<SessionMetadata> {
    return this.withLock(`uuid:${uuid}`, () => this._reopenUnlocked(uuid, workspace, configDir, fallbackModel, fallbackEffort, overrides))
  }

  private async _reopenUnlocked(uuid: string, workspace: string, configDir?: string, fallbackModel?: string, fallbackEffort?: import('@agent-hq-orchestron/shared').EffortLevel, overrides?: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel; useTmux?: boolean }): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    const REOPENABLE: SessionStatus[] = ['succeeded', 'killed', 'failed']
    if (!REOPENABLE.includes(session.status)) {
      throw new Error(`Cannot reopen session in ${session.status} state`)
    }

    // Cross-mode reopen is supported in both directions and for both
    // harnesses. Phase 1 gated it on the belief that a `codex exec` thread
    // might be invisible to the interactive TUI; on codex-cli 0.153.4 both
    // modes write BOTH the rollout JSONL and the thread_history SQLite, and a
    // Claude conversation has always been one JSONL store scanned identically
    // by `-p` and interactive. Both directions round-trip with full context —
    // measured, not assumed; see scratchpad/headless-phase2-verification.md.
    //
    // So no JSONL synthesis, no id rewriting: reopen just picks the mode —
    // through the masked resolver, so the global switch reaches this path
    // too and a reopen while it is off comes back in tmux either way.
    const targetUseTmux = this.resolveUseTmuxMasked(
      overrides?.useTmux ?? session.useTmux, 'reopen', uuid,
    )

    // Refuse when the underlying transcript doesn't exist — happens when the
    // original spawn failed before the agent wrote its first turn.
    // For codex interactive TUI sessions, transcript lives in SQLite (no jsonlPath);
    // skip the file check and verify SQLite has a thread entry instead.
    if (session.agentType === 'codex' && !session.jsonlPath) {
      if (!session.claudeSessionUuid) {
        throw new Error(
          `Cannot reopen: codex session has no thread id — initial spawn failed before processing. Start a fresh session instead.`,
        )
      }
      // Verify thread exists in SQLite
      const base = session.configDir && session.configDir !== '~'
        ? (session.configDir.startsWith('~/') ? path.join(os.homedir(), session.configDir.slice(2)) : session.configDir)
        : path.join(os.homedir(), '.codex')
      const dbPath = path.join(base, 'thread_history_1.sqlite')
      let hasThread = false
      try {
        const db = new Database(dbPath, { readonly: true, fileMustExist: true })
        const row = db.prepare('SELECT 1 FROM thread_items WHERE thread_id = ? LIMIT 1').get(session.claudeSessionUuid) as { '1': number } | undefined
        db.close()
        hasThread = !!row
      } catch { /* SQLite not accessible */ }
      if (!hasThread) {
        throw new Error(
          `Cannot reopen: codex thread ${session.claudeSessionUuid} not found in SQLite. Start a fresh session instead.`,
        )
      }
    } else {
      // Claude / codex-exec path: check JSONL rollout file exists.
      const { existsSync } = await import('node:fs')
      if (!existsSync(session.jsonlPath)) {
        throw new Error(
          `Cannot reopen: original conversation has no transcript on disk (${session.claudeSessionUuid}). ` +
          `The initial spawn likely failed before writing any turn. Start a fresh session with the same prompt instead.`,
        )
      }
    }

    // Precedence for model/effort: caller override > session's own value >
    // project default. Overrides let the user pick a different model/effort
    // just for this reopen without permanently mutating the record.
    const effectiveModel = overrides?.model ?? session.model ?? fallbackModel
    const effectiveEffort = overrides?.effort ?? session.effort ?? fallbackEffort

    // Reopening INTO headless runs nothing. There is no process to bring up
    // — a headless session is only ever alive for the length of a turn — so
    // "reopen" here means exactly "make this record live again, ready for
    // input". Spending a `-p --resume` invocation on an empty prompt would
    // burn a turn to accomplish nothing, and the user has not asked for one.
    //
    // The next send picks up from here through the normal turn path.
    if (!targetUseTmux) {
      await this.transition(uuid, 'spawning')
      const revived: SessionMetadata = {
        ...session,
        model: effectiveModel,
        effort: effectiveEffort,
        useTmux: false,
        status: 'spawning',
        // No process is held between turns, so the session owns no handle
        // until the next one starts. Clearing it also revokes ownership from
        // any completion still in flight from the session's previous life
        // (see stillOwns) — without that, a late transition could drag this
        // freshly-revived session straight back to `running`.
        tmuxName: '',
        endedAt: null,
        failureReason: undefined,
        pendingPrompt: null,
      }
      await writeJson(this.sessionPath(uuid), revived)
      return this.transition(uuid, 'idle')
    }

    const adapter = this.registry.getOrThrow(session.agentType)
    await this.ensureMemorySymlink(session.agentType, configDir ?? session.configDir, workspace)
    // Regenerate MCP config on every reopen so token/URL updates take effect.
    const mcpConfigPath = await this.ensureSessionMcpConfig(uuid)
    const handle = await adapter.resume(session.claudeSessionUuid, {
      ...await this.launchFields(session),
      workspace,
      configDir,
      model: effectiveModel,
      effort: effectiveEffort,
      mcpConfigPath,
    })

    // Manually rewrite session record — reopen changes tmuxName + jsonlPath
    // + endedAt (cleared) but keeps id, claudeSessionUuid, initialPrompt, etc.
    // Persist the effective model/effort so the UI shows them going forward.
    const updated: SessionMetadata = {
      ...session,
      model: effectiveModel,
      effort: effectiveEffort,
      // Persist the mode: reopening a headless session into tmux converts it
      // for good, so a later Kill + Reopen does not silently drop back.
      useTmux: true,
      status: 'spawning',
      tmuxName: handle.tmuxName,
      jsonlPath: handle.jsonlPath,
      endedAt: null,
    }
    await writeJson(this.sessionPath(uuid), updated)

    // Complete the spawn lifecycle (wait TUI ready → transition to idle/waiting).
    // We DON'T re-send the initial prompt on reopen — the resumed session
    // already has all history; user drives via /input for new turns.
    this.completeReopen(uuid, adapter, handle, {
      claudeSessionUuid: session.claudeSessionUuid,
      workspace,
      configDir: configDir ?? session.configDir,
      model: effectiveModel,
      effort: effectiveEffort,
    }).catch(async (err: unknown) => {
      const msg = (err as Error).message ?? String(err)
      console.error(`[session-manager] completeReopen failed for ${uuid}: ${msg}`)
      try {
        await this.transition(uuid, 'failed').catch(() => {})
        const failed = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (failed) {
          failed.failureReason = msg
          await writeJson(this.sessionPath(uuid), failed)
        }
      } catch { /* ignore */ }
    })

    return updated
  }

  private async completeReopen(
    uuid: string,
    adapter: import('@agent-hq-orchestron/shared').AgentAdapter,
    handle: import('@agent-hq-orchestron/shared').TmuxHandle,
    resumeCtx?: {
      claudeSessionUuid: string
      workspace: string
      configDir?: string
      model?: string
      effort?: import('@agent-hq-orchestron/shared').EffortLevel
    },
  ): Promise<void> {
    let currentHandle = handle
    let attempt = 0
    const MAX_ATTEMPTS = 2

    while (true) {
      try {
        await adapter.waitTuiReady(currentHandle, 30_000)
        break
      } catch (err: unknown) {
        const msg = (err as Error).message ?? ''
        const paneDied = msg.includes('can\'t find pane') || msg.includes('no such pane')
        attempt += 1
        if (!paneDied || attempt >= MAX_ATTEMPTS || !resumeCtx) throw err
        console.warn(`[session-manager] tmux pane died during reopen for ${uuid}, retrying (attempt ${attempt + 1}/${MAX_ATTEMPTS})`)
        await adapter.kill(currentHandle).catch(() => {})
        const mcpConfigPath = await this.ensureSessionMcpConfig(uuid)
        const fresh = await adapter.resume(resumeCtx.claudeSessionUuid, {
          ...await this.launchFields(await this.launchRecord(uuid)),
          workspace: resumeCtx.workspace,
          configDir: resumeCtx.configDir,
          model: resumeCtx.model,
          effort: resumeCtx.effort,
          mcpConfigPath,
        })
        currentHandle = fresh
        // Update the session record with the new tmux/jsonl handle.
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
        if (rec) {
          await writeJson(this.sessionPath(uuid), {
            ...rec,
            tmuxName: fresh.tmuxName,
            jsonlPath: fresh.jsonlPath,
          })
        }
      }
    }
    // Reopen goes STRAIGHT to idle — no fresh prompt to send.
    if (!(await this.stillOwns(uuid, currentHandle))) return
    await this.transition(uuid, 'waiting')
    await this.transition(uuid, 'running')
    await this.transition(uuid, 'idle')
  }

  /**
   * Clone/fork a session — spawn a NEW orchestron session that inherits the
   * original's Claude conversation (via --resume). Creates a new orchestron
   * UUID + new tmux; original session record is untouched.
   */
  async clone(uuid: string, spawnConfig: Pick<SpawnConfig, 'workspace' | 'configDir' | 'name'>, extraPrompt?: string, fallbackModel?: string, fallbackEffort?: import('@agent-hq-orchestron/shared').EffortLevel, overrides?: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel; useTmux?: boolean }): Promise<SessionMetadata> {
    return this.withLock(`uuid:${uuid}`, () => this._cloneUnlocked(uuid, spawnConfig, extraPrompt, fallbackModel, fallbackEffort, overrides))
  }

  private async _cloneUnlocked(uuid: string, spawnConfig: Pick<SpawnConfig, 'workspace' | 'configDir' | 'name'>, extraPrompt?: string, fallbackModel?: string, fallbackEffort?: import('@agent-hq-orchestron/shared').EffortLevel, overrides?: { model?: string; effort?: import('@agent-hq-orchestron/shared').EffortLevel; useTmux?: boolean }): Promise<SessionMetadata> {
    const active = await this.countActiveSessions()
    if (active >= this.maxConcurrent) {
      throw new PoolFullError(this.maxConcurrent)
    }

    const original = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!original) throw new Error(`Session not found: ${uuid}`)

    // Fork inherits the source conversation by resuming it, so it picks a
    // mode the same way reopen does — and, like reopen, is no longer gated
    // on the source's mode now that cross-mode resume is verified on both
    // harnesses. The fork's mode is the dialog's choice, else the source's,
    // masked by the global switch like every other spawn decision.
    const targetUseTmux = this.resolveUseTmuxMasked(
      overrides?.useTmux ?? original.useTmux, 'fork', uuid,
    )

    // Refuse when the source has no transcript to fork from — harness-aware
    // (mirrors the reopen check).
    if (original.agentType === 'codex' && !original.jsonlPath) {
      // Codex interactive TUI writes to SQLite (thread_history_1.sqlite), not
      // a rollout JSONL. Verify the thread row exists.
      if (!original.claudeSessionUuid) {
        throw new Error(
          `Cannot fork: codex session has no thread id — initial spawn failed before processing. Start a fresh session instead.`,
        )
      }
      const codexHome = original.configDir && original.configDir !== '~'
        ? (original.configDir.startsWith('~/') ? path.join(os.homedir(), original.configDir.slice(2)) : original.configDir)
        : path.join(os.homedir(), '.codex')
      const dbPath = path.join(codexHome, 'thread_history_1.sqlite')
      let hasThread = false
      try {
        const db = new Database(dbPath, { readonly: true, fileMustExist: true })
        const row = db.prepare('SELECT 1 FROM thread_items WHERE thread_id = ? LIMIT 1').get(original.claudeSessionUuid) as { '1': number } | undefined
        db.close()
        hasThread = !!row
      } catch { /* SQLite not accessible */ }
      if (!hasThread) {
        throw new Error(
          `Cannot fork: codex thread ${original.claudeSessionUuid} not found in SQLite (${dbPath}). Start a fresh session instead.`,
        )
      }
    } else {
      // Claude / codex-exec path: JSONL rollout file must exist on disk.
      const { existsSync } = await import('node:fs')
      if (!existsSync(original.jsonlPath)) {
        throw new Error(
          `Cannot fork: original conversation has no transcript on disk (${original.claudeSessionUuid}). ` +
          `Nothing to inherit. Start a fresh session instead.`,
        )
      }
    }

    // Overrides let the user pick different model/effort for the fork
    // without touching the original. Falls back to original's, then project.
    const effectiveModel = overrides?.model ?? original.model ?? fallbackModel
    const effectiveEffort = overrides?.effort ?? original.effort ?? fallbackEffort

    const newUuid = crypto.randomUUID()
    return this.withNewName(spawnConfig.name, newUuid, (name) =>
      this.launchClone(newUuid, name, original, spawnConfig, extraPrompt, { effectiveModel, effectiveEffort, targetUseTmux }))
  }

  private async launchClone(
    newUuid: string,
    name: string | undefined,
    original: SessionMetadata,
    spawnConfig: Pick<SpawnConfig, 'workspace' | 'configDir'>,
    extraPrompt: string | undefined,
    resolved: { effectiveModel?: string; effectiveEffort?: import('@agent-hq-orchestron/shared').EffortLevel; targetUseTmux: boolean },
  ): Promise<SessionMetadata> {
    const { effectiveModel, effectiveEffort, targetUseTmux } = resolved
    const adapter = this.registry.getOrThrow(original.agentType)
    await this.ensureMemorySymlink(original.agentType, spawnConfig.configDir ?? original.configDir, spawnConfig.workspace)
    // Fresh MCP config keyed to the CLONE's uuid so its ORCHESTRON_SESSION_ID
    // reflects the child, not the parent.
    const mcpConfigPath = await this.ensureSessionMcpConfig(newUuid)

    const now = new Date().toISOString()
    const baseRecord = {
      id: newUuid,
      name,
      projectId: original.projectId,
      agentType: original.agentType,
      model: effectiveModel,
      effort: effectiveEffort,
      status: 'spawning' as SessionStatus,
      parentSessionId: original.id,   // record fork lineage
      detached: original.detached,
      claudeSessionUuid: original.claudeSessionUuid,   // share Claude session
      configDir: original.configDir,
      cwdSlug: original.cwdSlug,
      useTmux: targetUseTmux,
      keepAwake: original.keepAwake ?? false,
      // Never on (see assertRemoteAllowed), and if the original ever had it,
      // explicitly off: the shared conversation would reconnect by itself.
      remoteControl: original.remoteControl === undefined ? undefined : null,
      initialPrompt: extraPrompt ? extraPrompt : `(fork of ${original.id.slice(0, 8)})`,
      finalResponse: null,
      tokenUsage: null,
      costUsd: null,
      startedAt: now,
      endedAt: null,
      lastActivityAt: now,
      metadata: { forkedFrom: original.id },
    }

    // ── Fork into headless ──────────────────────────────────────────────
    // No tmux to bring up, so the record is written straight to `idle` and
    // the fork's seed prompt (if any) runs as its first turn through the
    // ordinary headless turn path. Without a prompt the fork is simply a
    // second cursor onto the same conversation, waiting for input.
    //
    // Both fork records share the source's harness session id, so both write
    // to the same transcript — that is the pre-existing fork semantic, and
    // the reason Fork is offered only for terminal sources.
    if (!targetUseTmux) {
      const forked: SessionMetadata = {
        ...baseRecord,
        tmuxName: '',
        jsonlPath: original.jsonlPath,
      }
      await writeJson(this.sessionPath(newUuid), forked)
      await this.transition(newUuid, 'idle')

      if (extraPrompt) {
        const idled = await readJson<SessionMetadata | null>(this.sessionPath(newUuid), null)
        if (idled) {
          this.startHeadlessTurn(newUuid, idled, extraPrompt, spawnConfig.workspace, {
            model: effectiveModel,
            effort: effectiveEffort,
          }).catch(async (err: unknown) => {
            const msg = (err as Error).message ?? String(err)
            console.error(`[session-manager] headless fork seed turn failed for ${newUuid}: ${msg}`)
            const rec = await readJson<SessionMetadata | null>(this.sessionPath(newUuid), null)
            if (rec) await writeJson(this.sessionPath(newUuid), { ...rec, failureReason: msg })
          })
        }
      }
      return { ...forked, status: 'idle' }
    }

    // Spawn via adapter.resume — reuses the ORIGINAL claudeSessionUuid so
    // Claude loads that context. Fresh tmux name.
    const handle = await adapter.resume(original.claudeSessionUuid, {
      ...await this.launchFields(baseRecord),
      workspace: spawnConfig.workspace,
      configDir: spawnConfig.configDir,
      model: effectiveModel,
      effort: effectiveEffort,
      mcpConfigPath,
    })

    const session: SessionMetadata = {
      ...baseRecord,
      tmuxName: handle.tmuxName,
      jsonlPath: handle.jsonlPath,
    }

    await writeJson(this.sessionPath(newUuid), session)

    // Complete lifecycle: wait TUI ready, optionally send extraPrompt, transition
    this.completeReopen(newUuid, adapter, handle, {
      claudeSessionUuid: original.claudeSessionUuid,
      workspace: spawnConfig.workspace,
      configDir: spawnConfig.configDir ?? original.configDir,
      model: effectiveModel,
      effort: effectiveEffort,
    })
      .then(async () => {
        if (extraPrompt) {
          // Send the fork's optional new prompt after resume settles
          const inputAllowed: SessionStatus[] = ['idle', 'needs_input', 'waiting']
          const cur = await readJson<SessionMetadata | null>(this.sessionPath(newUuid), null)
          if (cur && inputAllowed.includes(cur.status)) {
            await adapter.sendPrompt(handle, extraPrompt)
            await this.transition(newUuid, 'running').catch(() => {})
            this.watchForTurnEnd(newUuid, handle.jsonlPath)
          }
        }
      })
      .catch(async (err: unknown) => {
        const msg = (err as Error).message ?? String(err)
        console.error(`[session-manager] clone completion failed for ${newUuid}: ${msg}`)
        try {
          await this.transition(newUuid, 'failed').catch(() => {})
          const failed = await readJson<SessionMetadata | null>(this.sessionPath(newUuid), null)
          if (failed) {
            failed.failureReason = msg
            await writeJson(this.sessionPath(newUuid), failed)
          }
        } catch { /* ignore */ }
      })

    return session
  }

  async kill(uuid: string): Promise<SessionMetadata> {
    // Same lock as the headless turn reconciler, so a kill landing while a
    // turn is being written cannot be clobbered back to `running`.
    return this.withLock(`uuid:${uuid}`, () => this._killUnlocked(uuid))
  }

  private async _killUnlocked(uuid: string): Promise<SessionMetadata> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    const watcher = this.turnWatchers.get(uuid)
    if (watcher) {
      watcher.close()
      this.turnWatchers.delete(uuid)
    }

    const adapter = this.registry.getOrThrow(session.agentType)
    await adapter.kill(handleFor(session))

    return this.transition(uuid, 'killed')
  }

  /**
   * Permanently remove the orchestron session record and its per-session MCP
   * config (both live + `.bak`). Distinct from `kill` — kill terminates the
   * live tmux and keeps the record in `killed` state for review; deleteRecord
   * removes the record entirely so it no longer appears in list/dashboard.
   *
   * Preserves everything the harness owns:
   * - <CLAUDE_CONFIG_DIR>/projects/<mangled-cwd>/<uuid>.jsonl transcript
   * - <CLAUDE_CONFIG_DIR>/file-history/<uuid>/* edit history
   * - codex rollout jsonl / SQLite thread_history
   * so the same session can be adopted back later via the Adopt flow.
   *
   * Preserves orchestron aggregates that reference the session id:
   * - metrics/sessions.jsonl (historical record)
   * - delegation/*.jsonl (parent/child edges become harmless orphans)
   *
   * State gate: only allowed for terminal states (`succeeded`, `killed`,
   * `failed`) or `sleeping` (no live tmux). For active states the caller
   * must kill first — refuses with a helpful error otherwise. If sleeping
   * still has a lingering tmux window (orphan-scan raced), kills tmux best-
   * effort before wiping the record.
   */
  async deleteRecord(uuid: string): Promise<{ deleted: string[] }> {
    return this.withLock(`uuid:${uuid}`, () => this._deleteRecordUnlocked(uuid))
  }

  private async _deleteRecordUnlocked(uuid: string): Promise<{ deleted: string[] }> {
    const session = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
    if (!session) throw new Error(`Session not found: ${uuid}`)

    const DELETABLE: SessionStatus[] = ['succeeded', 'killed', 'failed', 'sleeping']
    if (!DELETABLE.includes(session.status)) {
      throw new Error(`Cannot delete session in ${session.status} state. Kill it first (its record will move to 'killed' which is deletable).`)
    }

    // Close any in-memory watchers so the fs.watch handle isn't dangling.
    const watcher = this.turnWatchers.get(uuid)
    if (watcher) {
      watcher.close()
      this.turnWatchers.delete(uuid)
    }
    const timer = this.idleSweepers.get(uuid)
    if (timer) {
      clearTimeout(timer)
      this.idleSweepers.delete(uuid)
    }

    // Sleeping sessions have no tmux by construction, but an orphaned tmux
    // could still be alive if the boot-time scan missed it. Best-effort kill
    // via the adapter to avoid leaving a detached tmux writing to the
    // harness's JSONL after the record is gone.
    if (session.tmuxName) {
      try {
        const adapter = this.registry.getOrThrow(session.agentType)
        await adapter.kill(handleFor(session))
      } catch { /* tmux may already be gone — fine */ }
    }

    const { unlink } = await import('node:fs/promises')
    const deleted: string[] = []
    const candidates = [
      this.sessionPath(uuid),
      `${this.sessionPath(uuid)}.bak`,
      this.mcpConfigPath(uuid),
      `${this.mcpConfigPath(uuid)}.bak`,
      ...(this.remoteLauncher?.files(uuid) ?? []).flatMap((f) => [f, `${f}.bak`]),
    ]
    for (const p of candidates) {
      try {
        await unlink(p)
        deleted.push(p)
      } catch { /* file may not exist (e.g. no .bak yet, no mcp config) */ }
    }

    return { deleted }
  }

  /**
   * On boot, resume turn-end watchers for any session still marked `running`.
   * Watchers are in-memory only; without this, a server restart leaves
   * previously-running sessions unable to auto-transition to `awaiting_input`.
   * Uses startOffset=0 so a turn already ended in the JSONL still triggers.
   */
  async resumeWatchers(): Promise<void> {
    const sessions = await this.list()
    // One-time migration: legacy `awaiting_input` sessions become `idle` under
    // the new state model (backward-compat). If we later detect a question in
    // their last assistant text, the next watcher will bump them to needs_input.
    for (const s of sessions) {
      const legacyStatus = s.status as unknown as string
      if (legacyStatus === 'awaiting_input') {
        const migrated: SessionMetadata = { ...s, status: 'idle' }
        await writeJson(this.sessionPath(s.id), migrated).catch(() => {})
      }
    }
    // Re-read after migration
    const fresh = await this.list()
    for (const s of fresh) {
      // Headless has no turn_duration event to watch for, and its `running`
      // sessions are handled as boot orphans just below.
      if (s.status === 'running' && resolveUseTmux(s.useTmux)) {
        this.watchForTurnEnd(s.id, s.jsonlPath, { from: 0 })
      }
    }

    // Headless boot orphans. A headless turn is owned by an in-memory exit
    // promise inside the adapter; when the API process dies that promise dies
    // with it, and nothing will ever land the turn — the record would sit at
    // `running` forever. The child itself is not detached, so it is normally
    // gone too. Land the session in `idle` rather than `failed`: the turn's
    // output is already in the harness's own transcript, the conversation is
    // still resumable, and the user can just send the next turn.
    for (const s of fresh) {
      if (s.status !== 'running' || resolveUseTmux(s.useTmux)) continue
      console.warn(`[session-manager] boot orphan-scan: headless session ${s.id.slice(0, 8)} was mid-turn at prior shutdown, landing idle`)
      try {
        await this.transition(s.id, 'idle')
        const rec = await readJson<SessionMetadata | null>(this.sessionPath(s.id), null)
        if (rec) {
          rec.failureReason = 'orchestron API restarted while a headless turn was in flight; the turn was not observed to completion. Check the transcript, then send the next turn.'
          await writeJson(this.sessionPath(s.id), rec)
        }
      } catch { /* best-effort */ }
    }
    // Orphan cleanup: sessions marked `spawning` or `waiting` at API boot
    // time got orphaned by the previous process. Their in-flight
    // completeSpawn promise died with the old node process; no watcher
    // resumes them. If we leave them alone they stay stuck forever
    // (pane in tmux may be alive OR gone — either way orchestron doesn't
    // own the completion path any more). Best action: mark them `failed`
    // with a clear reason so the dashboard shows them as recoverable
    // (kill / delete-record / reopen with a fresh spawn), and best-
    // effort kill the tmux to release resources.
    for (const s of fresh) {
      if (s.status === 'spawning' || s.status === 'waiting') {
        const headless = !resolveUseTmux(s.useTmux)
        console.warn(`[session-manager] boot orphan-scan: session ${s.id.slice(0, 8)} was ${s.status} at prior shutdown, marking failed`)
        try {
          if (s.tmuxName) {
            const adapter = this.registry.get(s.agentType)
            if (adapter) {
              await adapter.kill(handleFor(s)).catch(() => {})
            }
          }
          await this.transition(s.id, 'failed').catch(() => {})
          const failed = await readJson<SessionMetadata | null>(this.sessionPath(s.id), null)
          if (failed) {
            failed.failureReason = headless
              ? `orchestron API restarted while the session was still ${s.status}; the headless child was never observed. Respawn to run the prompt again.`
              : `orchestron API restarted while session was still ${s.status}; tmux orphaned. Delete this record and spawn a fresh one.`
            await writeJson(this.sessionPath(s.id), failed)
          }
        } catch { /* best-effort */ }
      }
    }
  }

  async list(filter?: { status?: string; projectId?: string; from?: string; to?: string }): Promise<SessionMetadata[]> {
    const files = await listDir(this.sessionsDir)
    const sessions: SessionMetadata[] = []
    const { existsSync } = await import('node:fs')
    const { resolveClaudeTranscriptPath } = await import('../adapters/claude.js')

    await Promise.all(
      files
        .filter((f) => f.endsWith('.json'))
        .map(async (f) => {
          const uuid = f.replace(/\.json$/, '')
          const record = await readJson<SessionMetadata | null>(this.sessionPath(uuid), null)
          if (!record) return
          // Runtime hint: does the transcript still exist on disk? Consumed
          // by the UI to decide if Reopen/Fork are viable (they need the
          // conversation to resume from).
          // - Claude: JSONL file at record.jsonlPath must exist.
          // - Codex interactive: writes to SQLite (~/.codex/thread_history_1.sqlite),
          //   jsonlPath is empty. Use claudeSessionUuid (thread_id) presence as
          //   the indicator — the capture step only populates it after codex
          //   has written to SQLite, so a non-empty thread id == transcript exists.
          // Claude: prefer the recorded path, but fall back to rebuilding it
          // from configDir + cwdSlug + uuid so a record whose jsonlPath was
          // never filled in (spawn died early) or whose workspace moved
          // isn't reported as transcript-less while the file is right there.
          record.hasTranscript = record.agentType === 'codex'
            ? record.claudeSessionUuid !== ''
            : existsSync(resolveClaudeTranscriptPath(record, existsSync))
          sessions.push(record)
        }),
    )

    const filtered = sessions.filter(s => {
      if (filter?.status && s.status !== filter.status) return false
      if (filter?.projectId && s.projectId !== filter.projectId) return false
      if (filter?.from && s.startedAt < filter.from) return false
      if (filter?.to && s.startedAt > filter.to) return false
      return true
    })

    // Order by lastActivityAt desc — reflects the last meaningful event
    // (state transition, user input received, turn ended, wake-up). Falls
    // back to endedAt ?? startedAt for records written before the field
    // existed (pre-2026-09-06 sessions) so old sessions still sort sensibly.
    return filtered.sort((a, b) => {
      const at = a.lastActivityAt ?? a.endedAt ?? a.startedAt
      const bt = b.lastActivityAt ?? b.endedAt ?? b.startedAt
      return at < bt ? 1 : at > bt ? -1 : 0
    })
  }

  private async countActiveSessions(): Promise<number> {
    const all = await this.list()
    // Only sessions holding a LIVE tmux count toward the pool cap.
    // Terminal (succeeded/failed/killed) records are just JSON on disk.
    // Sleeping records are also cheap — tmux was released by the idle
    // sweeper, they wake on next `--resume` — so accumulating them
    // shouldn't block new spawns. Real wake-time overflow is bounded by
    // how many sleeping sessions the user ends up reopening at once,
    // which in practice is small enough not to need its own cap.
    const NON_LIVE: SessionStatus[] = ['succeeded', 'failed', 'killed', 'sleeping']
    // A headless session at rest is the same kind of cheap. Between turns its
    // child process is gone — `idle` / `needs_input` there holds no tmux, no
    // pty and no pid, so counting it would let a pile of finished one-shots
    // block new spawns for nothing. It counts again the moment a turn is
    // actually in flight (`spawning` / `running`).
    const HEADLESS_AT_REST: SessionStatus[] = ['idle', 'needs_input']
    return all.filter((s) => {
      if (NON_LIVE.includes(s.status)) return false
      if (!resolveUseTmux(s.useTmux) && HEADLESS_AT_REST.includes(s.status)) return false
      return true
    }).length
  }
}
