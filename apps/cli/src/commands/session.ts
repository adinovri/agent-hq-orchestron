import type { Command } from 'commander'
import { basename } from 'node:path'
import pc from 'picocolors'
import Table from 'cli-table3'
import { isSessionId, type RemoteStatus, type SessionMetadata } from '@agent-hq-orchestron/shared'
import { apiRaw, apiRequest, type CommonOpts } from '../helpers/api.js'
import { action, emit, withCommonOptions } from '../helpers/output.js'
import { compact, parseBoolFlag, resolveUseTmux } from '../helpers/mode.js'
import { readPromptOrStdin, requirePrompt } from '../helpers/stdin.js'
import { planAnswer } from '../helpers/answer.js'
import { collectRepeatable, parseVarAssignments, readAttachments, writeExport } from '../helpers/files.js'
import { assertEffort, effortHelp, type EffortEndpoint } from '../helpers/effort.js'

const NAME_HELP = 'Unique name to address the session by, instead of its id'

const STATUS_COLOR: Record<string, (s: string) => string> = {
  running: pc.green,
  idle: pc.cyan,
  busy: pc.yellow,
  needs_input: pc.yellow,
  sleeping: pc.gray,
  succeeded: pc.blue,
  failed: pc.red,
  killed: pc.gray,
  spawning: pc.yellow,
  waiting: pc.yellow,
}

function colorStatus(s: string): string {
  return (STATUS_COLOR[s] ?? ((x: string) => x))(s)
}

/** The fields every mutation echoes back, in one shape, so a caller scripting
 *  against `--json` gets the same keys from reopen, fork, respawn and adopt
 *  without branching on the verb. */
function sessionEnvelope(s: SessionMetadata): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name ?? null,
    remoteControl: s.remoteControl === true,
    sessionUuid: s.claudeSessionUuid,
    projectId: s.projectId,
    status: s.status,
    model: s.model ?? null,
    effort: s.effort ?? null,
    useTmux: s.useTmux ?? true,
    tmuxName: s.tmuxName,
  }
}

/** `coerced` rides along on any response the headless kill-switch rewrote.
 *  Silently dropping it would let a caller believe it got the headless session
 *  it asked for. */
function coercionNote(result: { coerced?: { reason?: string } }): string {
  return result.coerced ? pc.yellow(`  (coerced to tmux: ${result.coerced.reason ?? 'headless disabled'})`) : ''
}

/**
 * Fail when a name was asked for and the server did not apply it.
 *
 * An API that predates names drops the unknown field and answers 201, so
 * without this the caller goes on to address a session by a name nobody has.
 */
function requireName(asked: string | undefined, result: SessionMetadata): void {
  if (asked === undefined || result.name) return
  throw new Error(
    `session ${result.id} was created, but without the name "${asked}": ` +
      'the Orchestron API is older than this CLI. Update and restart it, then use `session rename`.',
  )
}

/** Same as requireName, for the Remote Control switch. */
function requireRemote(asked: boolean, result: SessionMetadata): void {
  if ((result.remoteControl === true) === asked) return
  throw new Error(
    `session ${result.id}: the Orchestron API ignored the Remote Control setting, so it is older than this CLI. Update and restart it.`,
  )
}

/** States `connect` stops waiting at. */
const REMOTE_SETTLED: Array<RemoteStatus['state']> = ['connected', 'failed', 'off', 'not-running']

/** Name and id for a human line, or just the id for an unnamed session. */
function label(s: SessionMetadata): string {
  return s.name ? `${s.name} ${pc.dim(s.id)}` : s.id
}

/** Flags shared by spawn and the three revival verbs.
 *
 *  `endpoint` picks the effort enum: spawn takes all six levels, the revival
 *  routes reject `ultra`. Same list drives the help text and the local check,
 *  so `--help` cannot advertise a level the route will 400. */
function withModeOptions(cmd: Command, endpoint: EffortEndpoint): Command {
  return cmd
    .option('--model <model>', 'Pin the harness model for this session')
    .option('--effort <level>', effortHelp(endpoint))
    .option('--headless', 'Run without tmux (one-shot `-p` turns)')
    .option('--tmux', 'Run in tmux (explicit override of the project default)')
}

interface ModeOpts extends CommonOpts {
  model?: string
  effort?: string
  headless?: boolean
  tmux?: boolean
}

/** Body for reopen / fork / respawn — all three take the same three keys, and
 *  all three treat an absent `useTmux` as "keep the session's own mode". */
function revivalBody(opts: ModeOpts): Record<string, unknown> {
  return compact({ model: opts.model, effort: opts.effort, useTmux: resolveUseTmux(opts) })
}

export function registerSession(program: Command): void {
  const session = program.command('session').description('Manage sessions (every <id> also takes a session name)')

  // ── read ────────────────────────────────────────────────────────────────

  withCommonOptions(
    session
      .command('list')
      .description('List sessions')
      .option('--project <projectId>', 'Filter by project ID')
      .option('--status <status>', 'Filter by status')
      .option('--tag <tags>', 'Filter by project tag (comma-separated)')
      .option('--from <date>', 'Only sessions started on or after this date')
      .option('--to <date>', 'Only sessions started on or before this date'),
  ).action(
    action(async (opts: CommonOpts & { project?: string; status?: string; tag?: string; from?: string; to?: string }) => {
      // Every filter is applied server-side — the route already supports all
      // five, and filtering here would page the whole list over the wire to
      // throw most of it away.
      const params = new URLSearchParams()
      if (opts.project) params.set('projectId', opts.project)
      if (opts.status) params.set('status', opts.status)
      if (opts.tag) params.set('tag', opts.tag)
      if (opts.from) params.set('from', opts.from)
      if (opts.to) params.set('to', opts.to)
      const qs = params.toString()
      // `GET /api/sessions` answers `{ sessions: [...] }`, not a bare array.
      // The previous version destructured it as an array and every real
      // invocation died on "sessions is not iterable" — which no test caught,
      // because none of them ran against a response shaped like the API's.
      const { sessions } = await apiRequest<{ sessions: SessionMetadata[] }>(
        opts,
        `/api/sessions${qs ? `?${qs}` : ''}`,
      )
      if (opts.json) {
        process.stdout.write(JSON.stringify({ ok: true, count: sessions.length, sessions }, null, 2) + '\n')
        return
      }
      if (sessions.length === 0) {
        process.stdout.write(pc.dim('No sessions.\n'))
        return
      }
      const t = new Table({ head: ['ID', 'Name', 'Status', 'Mode', 'Model', 'Cost', 'Started'] })
      for (const s of sessions) {
        t.push([
          pc.gray(s.id.slice(0, 8)),
          s.name ?? pc.dim(s.tmuxName.slice(0, 20)),
          colorStatus(s.status),
          (s.useTmux ?? true) ? 'tmux' : 'headless',
          s.model ?? '—',
          s.costUsd != null ? `$${s.costUsd.toFixed(4)}` : '—',
          s.startedAt.slice(0, 16),
        ])
      }
      process.stdout.write(t.toString() + '\n')
    }),
  )

  withCommonOptions(session.command('get <id>').description('Show one session record')).action(
    action(async (id: string, opts: CommonOpts) => {
      const s = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}`)
      if (opts.json) {
        process.stdout.write(JSON.stringify({ ok: true, session: s }, null, 2) + '\n')
        return
      }
      const t = new Table()
      t.push(
        { ID: s.id },
        { Name: s.name ?? '—' },
        { Project: s.projectId },
        { Status: colorStatus(s.status) },
        { Mode: (s.useTmux ?? true) ? 'tmux' : 'headless' },
        { 'Keep awake': s.keepAwake ? pc.cyan('on') : pc.dim('off') },
        { 'Remote control': s.remoteControl ? pc.cyan('on') : pc.dim('off') },
        { Model: s.model ?? '—' },
        { Effort: s.effort ?? '—' },
        { Harness: s.claudeSessionUuid },
        { Cost: s.costUsd != null ? `$${s.costUsd.toFixed(4)}` : '—' },
        { Pending: s.pendingPrompt ? 'selector' : s.pendingInquiry ? 'inquiry' : '—' },
      )
      process.stdout.write(t.toString() + '\n')
    }),
  )

  // ── spawn ───────────────────────────────────────────────────────────────

  withModeOptions(
    withCommonOptions(
      session
        .command('spawn')
        .description('Spawn a new session')
        .requiredOption('--project <projectId>', 'Project ID')
        .option('--prompt <prompt>', 'Initial prompt (else read from stdin)')
        .option('--template <templateId>', 'Prompt template to render instead of --prompt')
        .option('--var <name=value>', 'Template variable (repeatable)', collectRepeatable, [])
        .option('--attachment <file>', 'File to attach to the first turn (repeatable)', collectRepeatable, [])
        .option('--agent <agent>', 'Agent type override')
        .option('--parent <sessionId>', 'Record this spawn as a child of another session')
        .option('--detached', 'Spawn detached (no parent tracking)')
        .option('--name <name>', NAME_HELP)
        .option('--keep-awake', 'Prevent idle sweep for this session (padlock ON from the start)')
        .option('--remote-control', 'Let the session be driven directly from claude.ai and the Claude apps (needs --name)'),
    ),
    'spawn',
  ).action(
    action(
      async (
        opts: ModeOpts & {
          project: string
          prompt?: string
          template?: string
          var: string[]
          attachment: string[]
          agent?: string
          parent?: string
          detached?: boolean
          keepAwake?: boolean
          remoteControl?: boolean
          name?: string
        },
      ) => {
        assertEffort(opts.effort, 'spawn')
        // A template renders its own prompt server-side, so stdin is only
        // consulted when neither was named — otherwise piping into a
        // templated spawn would silently add a second, conflicting body.
        const prompt = opts.template ? opts.prompt : await readPromptOrStdin(opts.prompt)
        if (!opts.template && !prompt) {
          throw new Error('spawn needs --prompt, a piped prompt on stdin, or --template')
        }

        const body = compact({
          projectId: opts.project,
          prompt,
          template: opts.template,
          vars: opts.var.length > 0 ? parseVarAssignments(opts.var) : undefined,
          agentType: opts.agent,
          parentSessionId: opts.parent,
          detached: opts.detached,
          model: opts.model,
          effort: opts.effort,
          useTmux: resolveUseTmux(opts),
          keepAwake: opts.keepAwake ? true : undefined,
          remoteControl: opts.remoteControl ? true : undefined,
          name: opts.name,
        })

        let result: SessionMetadata & { coerced?: { reason?: string } }
        if (opts.attachment.length > 0) {
          // Multipart carries the whole payload in a `body` field so the
          // server parses one JSON document rather than re-deriving types
          // from stringified form fields (which is how `useTmux` used to
          // arrive as the string "false").
          const form = new FormData()
          form.append('body', JSON.stringify(body))
          for (const { name, blob } of await readAttachments(opts.attachment)) {
            form.append('file', blob, name)
          }
          result = await apiRequest(opts, '/api/sessions', { method: 'POST', rawBody: form })
        } else {
          result = await apiRequest(opts, '/api/sessions', { method: 'POST', body })
        }

        requireName(opts.name, result)
        if (opts.remoteControl) requireRemote(true, result)
        emit(
          opts,
          { ...sessionEnvelope(result), coerced: result.coerced ?? null, attachments: opts.attachment.length },
          pc.green('Session spawned: ') + label(result) + coercionNote(result),
        )
      },
    ),
  )

  // ── revival ─────────────────────────────────────────────────────────────

  for (const [verb, path, done] of [
    ['reopen', 'reopen', 'Reopened'],
    ['respawn', 'respawn', 'Respawned'],
  ] as const) {
    withModeOptions(
      withCommonOptions(
        session
          .command(`${verb} <id>`)
          .description(
            verb === 'reopen'
              ? 'Wake a terminal session back into its own harness conversation'
              : 'Start the session over from its initial prompt (fresh harness conversation)',
          ),
      ),
      'revival',
    ).action(
      action(async (id: string, opts: ModeOpts) => {
        assertEffort(opts.effort, 'revival')
        const result = await apiRequest<SessionMetadata & { coerced?: { reason?: string } }>(
          opts,
          `/api/sessions/${encodeURIComponent(id)}/${path}`,
          { method: 'POST', body: revivalBody(opts) },
        )
        emit(
          opts,
          { ...sessionEnvelope(result), coerced: result.coerced ?? null },
          pc.green(`${done}: `) + label(result) + ` (${colorStatus(result.status)})` + coercionNote(result),
        )
      }),
    )
  }

  // `fork` in the UI, `clone` on the wire. The CLI takes the UI's word — it
  // is what the docs and the dialog say — and keeps `clone` as a hidden alias
  // so anything written against the endpoint name still runs.
  withModeOptions(
    withCommonOptions(
      session
        .command('fork <id>')
        .alias('clone')
        .description('Branch a new session off this one, sharing its harness conversation')
        .option('--prompt <prompt>', 'Seed the fork with a new user turn (else read from stdin)')
        .option('--name <name>', NAME_HELP),
    ),
    'revival',
  ).action(
    action(async (id: string, opts: ModeOpts & { prompt?: string; name?: string }) => {
      assertEffort(opts.effort, 'revival')
      const prompt = await readPromptOrStdin(opts.prompt)
      const result = await apiRequest<SessionMetadata & { coerced?: { reason?: string } }>(
        opts,
        `/api/sessions/${encodeURIComponent(id)}/clone`,
        { method: 'POST', body: { ...revivalBody(opts), ...compact({ prompt, name: opts.name }) } },
      )
      requireName(opts.name, result)
      emit(
        opts,
        { ...sessionEnvelope(result), forkedFrom: id, coerced: result.coerced ?? null },
        pc.green('Forked: ') + label(result) + pc.dim(` (from ${isSessionId(id) ? id.slice(0, 8) : id})`) + coercionNote(result),
      )
    }),
  )

  // ── lifecycle ───────────────────────────────────────────────────────────

  // Archive IS the "mark done" action — `POST /api/sessions/:uuid/archive`
  // transitions the record through completing to `succeeded`, which is the
  // terminal state the web UI's "Mark success" button produces.
  //
  // The route takes no body at all: there is no `success` flag and no second
  // endpoint, so a `mark-success` verb would be a name the API does not have,
  // implying a distinction it cannot make. It shipped briefly as an alias and
  // is gone again — one endpoint, one verb.
  withCommonOptions(
    session
      .command('archive <id>')
      .description('Soft-close a session: kill its tmux and mark it succeeded'),
  ).action(
    action(async (id: string, opts: CommonOpts) => {
      const result = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}/archive`, { method: 'POST' })
      emit(opts, sessionEnvelope(result), pc.blue('Archived: ') + result.id + ` (${colorStatus(result.status)})`)
    }),
  )

  withCommonOptions(session.command('kill <id>').description('Kill a session and its descendants')).action(
    action(async (id: string, opts: CommonOpts) => {
      const result = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
      emit(
        opts,
        result ? sessionEnvelope(result) : { id },
        pc.red('Session killed: ') + id,
      )
    }),
  )

  withCommonOptions(
    session
      .command('rm <id>')
      .alias('delete-record')
      .description('Permanently delete the orchestron record (terminal/sleeping only; transcript stays on disk)'),
  ).action(
    action(async (id: string, opts: CommonOpts) => {
      const result = await apiRequest<Record<string, unknown>>(opts, `/api/sessions/${encodeURIComponent(id)}/record`, { method: 'DELETE' })
      emit(opts, { id, ...(result ?? {}) }, pc.red('Record deleted: ') + id)
    }),
  )

  withCommonOptions(
    session.command('interrupt <id>').description('Abort the in-flight turn; the session stays alive'),
  ).action(
    action(async (id: string, opts: CommonOpts) => {
      const result = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}/interrupt`, { method: 'POST' })
      emit(opts, sessionEnvelope(result), pc.yellow('Interrupted: ') + result.id + ` (${colorStatus(result.status)})`)
    }),
  )

  withCommonOptions(
    session
      .command('rename <id> <name>')
      .description('Name a session, or change its name. Not while a turn is running; the old name is never reused'),
  ).action(
    action(async (id: string, name: string, opts: CommonOpts) => {
      const result = await apiRequest<SessionMetadata & { renamePending?: boolean }>(opts, `/api/sessions/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { name },
      })
      if (!result.name) throw new Error('the Orchestron API is older than this CLI and ignored the name. Update and restart it.')
      const pending = result.renamePending ? pc.yellow('  (Claude shows the new name after the next reopen)') : ''
      emit(
        opts,
        { ...sessionEnvelope(result), renamePending: result.renamePending ?? false },
        pc.green('Renamed: ') + label(result) + pending,
      )
    }),
  )

  // ── metadata ────────────────────────────────────────────────────────────

  withCommonOptions(
    session
      .command('metadata <id>')
      .description('Edit model / effort / run mode on a resting session')
      .option('--model <model>', 'New model')
      .option('--effort <level>', effortHelp('metadata', { allowClear: true }))
      .option('--use-tmux <bool>', 'true to run in tmux, false for headless')
      .option('--keep-awake <bool>', 'true to lock the padlock on, false to release (flippable from any state)')
      .option('--remote-control <bool>', 'true to let the session be driven directly from claude.ai and the Claude apps, false for Orchestron only (on its own, from any state)'),
  ).action(
    action(async (id: string, opts: CommonOpts & { model?: string; effort?: string; useTmux?: string; keepAwake?: string; remoteControl?: string }) => {
      assertEffort(opts.effort, 'metadata', { allowClear: true })
      const useTmux = parseBoolFlag(opts.useTmux, '--use-tmux')
      const keepAwake = parseBoolFlag(opts.keepAwake, '--keep-awake')
      const remoteControl = parseBoolFlag(opts.remoteControl, '--remote-control')
      const body = compact({ model: opts.model, effort: opts.effort, useTmux, keepAwake, remoteControl })
      if (Object.keys(body).length === 0) {
        throw new Error('nothing to change — pass at least one of --model, --effort, --use-tmux, --keep-awake, --remote-control')
      }
      const result = await apiRequest<SessionMetadata & { coerced?: { reason?: string } }>(
        opts,
        `/api/sessions/${encodeURIComponent(id)}`,
        { method: 'PATCH', body },
      )
      if (remoteControl !== undefined) requireRemote(remoteControl, result)
      emit(
        opts,
        { ...sessionEnvelope(result), changed: Object.keys(body), coerced: result.coerced ?? null },
        pc.green('Metadata updated: ') +
          result.id +
          pc.dim(` model=${result.model ?? '—'} effort=${result.effort ?? '—'} mode=${(result.useTmux ?? true) ? 'tmux' : 'headless'} keep-awake=${result.keepAwake ? 'on' : 'off'} remote-control=${result.remoteControl ? 'on' : 'off'}`) +
          coercionNote(result),
      )
    }),
  )

  withCommonOptions(
    session
      .command('connect <id>')
      .description('Open a session if need be, with Remote Control on, and wait until it is connected. Refuses if Remote Control was switched off for it')
      .option('--timeout <seconds>', 'How long to wait for the connection', '60'),
  ).action(
    action(async (id: string, opts: CommonOpts & { timeout: string }) => {
      const timeout = Number(opts.timeout)
      if (!Number.isFinite(timeout) || timeout < 0) throw new Error('--timeout takes a number of seconds')
      const s = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}/connect`, { method: 'POST' })
      const deadline = Date.now() + timeout * 1000
      let remote: RemoteStatus
      for (;;) {
        remote = await apiRequest<RemoteStatus>(opts, `/api/sessions/${s.id}/remote`)
        if (REMOTE_SETTLED.includes(remote.state) || Date.now() >= deadline) break
        await new Promise((r) => setTimeout(r, 1000))
      }
      if (remote.state !== 'connected' && remote.state !== 'unknown') {
        // A launch that died says why on the record.
        const { failureReason } = await apiRequest<SessionMetadata>(opts, `/api/sessions/${s.id}`)
        const why: Partial<Record<RemoteStatus['state'], string>> = {
          pending: 'it is in the middle of a turn, has commands running in the background, or is waiting for an answer. Remote Control comes on when that ends',
          failed: 'Claude could not connect. Open the session to see its message',
          'not-running': failureReason ?? 'it is not running',
        }
        throw new Error(`session ${s.name ?? s.id} is not connected: ${why[remote.state] ?? `still ${remote.state} after ${timeout}s`}`)
      }
      emit(
        opts,
        { id: s.id, name: s.name ?? null, state: remote.state, remoteSessionId: remote.remoteSessionId },
        remote.state === 'connected'
          ? pc.green('Connected: ') + label(s)
          : pc.yellow('Open, but Claude shows no sign of a connection: ') + label(s),
      )
    }),
  )

  // ── turns ───────────────────────────────────────────────────────────────

  withCommonOptions(
    session
      .command('send <id>')
      .description('Send a user turn to a session (wakes it if sleeping)')
      .option('--prompt <prompt>', 'Prompt text (else read from stdin)'),
  ).action(
    action(async (id: string, opts: CommonOpts & { prompt?: string }) => {
      const prompt = requirePrompt(await readPromptOrStdin(opts.prompt), 'session send')
      const result = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}/input`, {
        method: 'POST',
        body: { prompt },
      })
      emit(
        opts,
        { ...sessionEnvelope(result), promptChars: prompt.length },
        pc.green('Sent: ') + result.id + ` (${colorStatus(result.status)})`,
      )
    }),
  )

  withCommonOptions(
    session
      .command('answer <id>')
      .description('Answer whatever the session is waiting on — selector modal or structured inquiry')
      .option('--choice <selector-or-text>', 'Option number, or text matching an option')
      .option('--text <answer>', 'Free-text answer (skips option matching)')
      .option('--field <name=value>', 'Answer one inquiry field (repeatable)', collectRepeatable, []),
  ).action(
    action(async (id: string, opts: CommonOpts & { choice?: string; text?: string; field: string[] }) => {
      const current = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}`)
      const plan = planAnswer(current, { choice: opts.choice, text: opts.text, fields: opts.field })

      if (plan.kind === 'prompt') {
        const result = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}/answer-prompt`, {
          method: 'POST',
          body: { index: plan.index },
        })
        emit(
          opts,
          { ...sessionEnvelope(result), answered: 'prompt', index: plan.index, option: plan.label },
          pc.green('Answered selector: ') + `${plan.index}) ${plan.label}`,
        )
        return
      }

      const result = await apiRequest<SessionMetadata>(opts, `/api/sessions/${encodeURIComponent(id)}/input`, {
        method: 'POST',
        body: { prompt: plan.prompt },
      })
      emit(
        opts,
        { ...sessionEnvelope(result), answered: 'inquiry', prompt: plan.prompt },
        pc.green('Answered inquiry: ') + plan.prompt.replace(/\n/g, ' | ').slice(0, 80),
      )
    }),
  )

  // ── adopt / import / export ─────────────────────────────────────────────

  withCommonOptions(
    session
      .command('adopt <harnessUuid>')
      .description('Take an existing harness session (started outside orchestron) under management')
      .requiredOption('--project <projectId>', 'Project to adopt it into')
      .option('--model <model>', 'Pin the model on the new record')
      .option('--effort <level>', effortHelp('adopt'))
      .option('--headless', 'Manage it headless')
      .option('--tmux', 'Manage it in tmux')
      .option('--name <name>', NAME_HELP)
      .option('--dry-run', 'Validate only — do not create the record'),
  ).action(
    action(async (harnessUuid: string, opts: ModeOpts & { project: string; dryRun?: boolean; name?: string }) => {
      assertEffort(opts.effort, 'adopt')
      const body = compact({
        projectId: opts.project,
        harnessSessionId: harnessUuid,
        model: opts.model,
        effort: opts.effort,
        useTmux: resolveUseTmux(opts),
        name: opts.name,
      })
      if (opts.dryRun) {
        const check = await apiRequest<Record<string, unknown>>(opts, '/api/sessions/adopt/validate', {
          method: 'POST',
          body,
        })
        emit(opts, { dryRun: true, ...check }, pc.cyan('Adopt validation: ') + JSON.stringify(check))
        return
      }
      const result = await apiRequest<SessionMetadata & { coerced?: { reason?: string } }>(
        opts,
        '/api/sessions/adopt',
        { method: 'POST', body },
      )
      requireName(opts.name, result)
      emit(
        opts,
        { ...sessionEnvelope(result), adoptedFrom: harnessUuid, coerced: result.coerced ?? null },
        pc.green('Adopted: ') + label(result) + pc.dim(` (harness ${harnessUuid.slice(0, 8)})`) + coercionNote(result),
      )
    }),
  )

  withCommonOptions(
    session
      .command('import <file>')
      .description('Import a session bundle (.jsonl or .tar.gz) exported from another host')
      .requiredOption('--project <projectId>', 'Project to import into')
      .option('--headless', 'Run the imported session headless')
      .option('--tmux', 'Run the imported session in tmux')
      .option('--name <name>', NAME_HELP),
  ).action(
    action(async (file: string, opts: ModeOpts & { project: string; name?: string }) => {
      const [attachment] = await readAttachments([file])
      const form = new FormData()
      form.append('file', attachment!.blob, attachment!.name)
      form.append('projectId', opts.project)
      // Multipart has no types: the route accepts only the two literal
      // spellings, and an absent field means "however this project runs".
      const useTmux = resolveUseTmux(opts)
      if (useTmux !== undefined) form.append('useTmux', String(useTmux))
      if (opts.name !== undefined) form.append('name', opts.name)

      const result = await apiRequest<SessionMetadata & { coerced?: { reason?: string }; uuidRegenerated?: boolean }>(
        opts,
        '/api/sessions/import',
        { method: 'POST', rawBody: form },
      )
      requireName(opts.name, result)
      emit(
        opts,
        {
          ...sessionEnvelope(result),
          importedFrom: basename(file),
          uuidRegenerated: result.uuidRegenerated ?? false,
          coerced: result.coerced ?? null,
        },
        pc.green('Imported: ') +
          label(result) +
          pc.dim(` from ${basename(file)}`) +
          (result.uuidRegenerated ? pc.yellow(' (UUID collision — regenerated)') : '') +
          coercionNote(result),
      )
    }),
  )

  withCommonOptions(
    session
      .command('export <id>')
      .description('Download a session bundle for transfer to another host')
      .requiredOption('--out <path>', 'Where to write the bundle')
      .option('--format <jsonl|tar.gz>', 'Assert the expected bundle format'),
  ).action(
    action(async (id: string, opts: CommonOpts & { out: string; format?: string }) => {
      const res = await apiRaw(opts, `/api/sessions/${encodeURIComponent(id)}/export`)
      const written = await writeExport(res, opts.out, opts.format)
      emit(
        opts,
        { id, path: written.path, format: written.format, bytes: written.bytes, sourceUuid: written.sourceUuid },
        pc.green('Exported: ') + written.path + pc.dim(` (${written.format}, ${written.bytes} bytes)`),
      )
    }),
  )

  // ── transcript ──────────────────────────────────────────────────────────

  withCommonOptions(session.command('logs <id>').description('Tail the SSE transcript for a session')).action(
    action(async (id: string, opts: CommonOpts) => {
      const { EventSource } = await import('eventsource')
      const { resolveApiBase, resolveToken } = await import('../helpers/api.js')
      const url = `${resolveApiBase(opts)}/api/sessions/${id}/transcript`
      const headers: Record<string, string> = {}
      const token = resolveToken(opts)
      if (token) headers['Authorization'] = `Bearer ${token}`
      const es = new EventSource(url, { headers } as ConstructorParameters<typeof EventSource>[1])
      if (!opts.json) process.stdout.write(pc.cyan(`Tailing transcript for ${id}...\n`))
      es.addEventListener('message', (e: MessageEvent) => {
        process.stdout.write(String(e.data) + '\n')
      })
      es.addEventListener('error', () => {
        if (!opts.json) process.stdout.write(pc.gray('\n[Stream ended]\n'))
        // Closing the source is what lets the process end; `process.exit`
        // here would drop whatever transcript lines are still in the pipe.
        es.close()
      })
    }),
  )
}
