# agent-hq-orchestron

A web-based supervisor for coding agents (Claude and Codex; OpenCode
adapter on the roadmap). Runs locally and drives your own `claude` /
`codex` CLI, interactively under tmux by default. When that CLI is signed in
with a plan (Anthropic Pro/Max, ChatGPT Plus/Pro), sessions use your
subscription quota, not API credit.

Inspired by [Tycho](https://github.com/firewalker06/tycho); this project
reimplements the core ideas (agent orchestration, delegation lineage,
file-based storage) as a TypeScript + Node.js + Next.js web app.

## What it does

- **Spawn & supervise** long-running Claude or Codex sessions from any
  device on your tailnet, each running in its own tmux window on the
  host.
- **Multi-project + multi-harness** — one dashboard, sessions scoped per
  project, mix Claude / Codex harnesses (OpenCode planned). Claude is on by
  default; turn Codex on with `adapters.codex` in the
  [config file](docs/DEPLOY.md#4-configure).
- **Full session lifecycle** — reopen a terminal session (resume the
  same conversation via `claude --resume` or `codex resume <uuid>`),
  fork one to explore a divergent path, respawn from the same prompt
  with a fresh conversation, interrupt a running turn, queue prompts
  while the model is thinking. Each of those three actions opens a
  dialog with per-call model + effort override.
- **Named sessions** — give a session a unique name when you create it, or
  rename it later (the pencil next to its title in the dashboard, or
  `orchestron session rename`), and use that name anywhere the CLI or API
  takes a session id: `orchestron session reopen tax-report`.
  A name belongs to its session for good — archiving, renaming or deleting
  the session never frees it for another one. The Claude session inside gets
  the same name, so it is also what you see in the prompt box, the terminal
  title and `/resume`. In the dashboard and the TUI the name is the title of
  the session, in the list and on its own page, and you can search for it. See
  [Session names](docs/USAGE.md#session-names).
- **Remote Control (opt-in)** — a switch per named Claude session, with its
  button right beside keep-awake. On, you can talk to that session directly
  from claude.ai or the Claude app, and from your other Claude sessions; off,
  it only listens to Orchestron. `orchestron session connect tax-report` opens a session and
  waits until it is reachable. Off for the whole instance until you set
  `"enableRemoteControl": true`. A small
  [skill](skills/orchestron-sessions/SKILL.md) teaches a Claude Code session on
  the machine to do that for you when you say "do this in session X". See
  [Remote Control](docs/USAGE.md#remote-control).
- **Headless mode (opt-in)** — untick *Use tmux* on a spawn (or set the
  project default) and the session runs without an interactive TUI: each
  turn is its own `claude -p --resume` / `codex exec resume` child process,
  and the session rests in `idle` between them. Still multi-turn, still
  interruptible, still forkable — what you give up is the live TUI to
  attach to and sleep-on-idle. An agent with no pane asks questions through
  a structured `inquiry` field that the session page renders as a form.
  Every path that creates or revives a session carries a *Use tmux*
  checkbox — Spawn, Reopen, Fork, Respawn, Adopt and Import — so a
  session can cross between modes in either direction without losing
  context. The `spawn_session` MCP tool takes the same choice, so an
  agent can fan out into headless children rather than a rack of panes.
  `"enableHeadlessMode": false` in `~/.orchestron/config.json` is the
  fleet-wide off switch — it hides the toggle and coerces headless
  requests to tmux rather than failing them. See
  [Headless mode](docs/USAGE.md#headless-mode-no-tmux).
- **Sleep on idle** — sessions unused for 15 min (`idleTimeoutMs`) go to
  `sleeping` (tmux released, no resources held). Sending input auto-wakes
  them via the harness's native resume flag in ~3 s.
- **Keep awake** — a switch per session that turns that sleep off, for one
  you want to keep open. It is the padlock on the card and the session page,
  a checkbox in the spawn dialog, `l` in the TUI, and `--keep-awake` on
  `session spawn` / `session metadata`. See
  [Keep awake](docs/USAGE.md#keep-awake).
- **Busy status** — when a Claude turn is over but a command it started
  still runs in the background, such as a dev server or a long build, the
  session shows `busy` instead of `idle` and isn't put to sleep under it.
  You can still send it input. See
  [Busy](docs/USAGE.md#busy-background-commands-still-running).
- **Shared memory pool** — Claude sessions across every workspace
  symlink `<configDir>/projects/<cwd>/memory/` → `~/.claude/shared-memory/`,
  so MEMORY.md and entries are visible fleet-wide. Codex sessions get
  the equivalent for their curated cross-thread memory: every session
  symlinks `<CODEX_HOME>/memories_1.sqlite` → `~/.codex-shared-memory/memories_1.sqlite`
  (only the memories DB is pooled — `thread_history` / `goals` / `queue`
  stay per-CODEX_HOME so conversation state remains isolated per identity).
- **Context indicator** — the transcript header shows live
  `ctx N / limit [bar] ⤴compactions` so you know how heavy a session
  is running. For Claude the limit follows the session's model: 1M for
  Fable and for Opus and Sonnet from 4.6 on, 200K for Haiku and older
  models. Codex reports its own limit, in headless sessions. See
  [Context usage indicator](docs/USAGE.md#context-usage-indicator).
- **AskUserQuestion inline** — when Claude asks a structured question,
  the transcript renders it as a card with the options as clickable
  pills (plus an `✎ Other` free-text). Pick, hit send, answer goes
  back to the session — no need to attach to the tmux pane to reply.
- **File attachments** — drag, paste or pick files in the spawn dialog and
  the message box, or pass `--attachment` to `session spawn`.
- **Pending-prompt banner** — a 20 s background sweep watches every
  live claude AND codex tmux pane for the universal TUI selector
  modal (permission approval, AskUserQuestion buffered by claude,
  codex trust prompt). When detected the session transitions to
  `needs_input` and the session detail page renders a clickable
  banner — pick an option, orchestron sends the corresponding
  arrow-nav + Enter into the pane to answer the modal.
- **Adopt existing sessions** — import a claude / codex session started
  outside orchestron (via `claude --resume`, a background job, another
  supervisor) into a new orchestron record, in tmux or headless. The
  source session's own mode does not constrain the choice. Pre-check
  refuses adoption when a live process on the host is already holding
  the UUID, so two writers can't race the same transcript.
- **Delete record** — trash icon on finished or sleeping sessions removes the
  orchestron record without touching the harness transcript, so a
  session can always be re-adopted later.
- **Export / import session bundles** — download the harness transcript
  as a single `.jsonl` (claude / codex rollout) or `.tar.gz` (codex TUI
  SQLite dump), upload it into another orchestron host to restore the
  session in-place. UUID collisions at the destination are auto-resolved
  by regenerating and rewriting the transcript.
- **Cron-scheduled spawns** — YAML-importable schedules with live-preview
  of the next fires.
- **Agent-to-agent coordination** — auto-injected MCP server so a running
  agent can spawn children, poll their state, message peers, and share
  key-value notes (with depth/rate guardrails). The **Graph** page draws a
  session and everything it spawned as a tree.
- **Metrics** — tokens, estimated cost and duration of your Claude sessions,
  per day, project and session on the **Metrics** page, and also per model or
  harness with `orchestron metrics`. Cost is worked out from the transcripts at
  Anthropic's published API prices, so on a subscription it is a yardstick,
  not a bill. Codex sessions aren't counted. See
  [Metrics](docs/USAGE.md#104-metrics).
- **CLI and TUI** — run it all from a terminal, or from a script; see
  [below](#command-line-and-terminal-ui).
- **PWA UI** — installable on iOS/Android, dark themes (Orchestron
  default, Tycho warm-orange, light), polling-based transcript view.

## Command line and terminal UI

Link the CLI once after a build, then run it from anywhere:

```bash
(cd apps/cli && npm link)
orchestron doctor                 # checks tmux, claude, git, config and the API
```

| Command | What it does |
|---|---|
| `orchestron session` | Spawn, send, answer, reopen, fork, archive, adopt, import / export |
| `orchestron project`, `orchestron schedule` | Manage projects and cron schedules |
| `orchestron watch <session>` | Follow a transcript live |
| `orchestron batch <file.yaml>` | Run a list of steps, passing results from one to the next |
| `orchestron repl` | Interactive shell with history and tab-complete |
| `orchestron metrics` | Tokens and cost by day, project, session, harness or model |
| `orchestron token`, `orchestron qr` | Create the bearer token, pair a phone |
| `orchestron serve` | Start the API |
| `orchestron tui` | Full-screen terminal dashboard |

On the host itself the CLI finds the server and token in
`~/.orchestron/config.json`. From elsewhere, use `--url` / `--token` or
`$ORCHESTRON_URL` / `$ORCHESTRON_TOKEN`. The `session`, `project`,
`schedule` and `metrics` commands print one JSON envelope with `--json`, for
scripts.

The TUI covers the dashboard, session pages, spawn, adopt, import, schedules,
projects and metrics. It runs through `tsx`, which has to be on your `PATH`,
and it doesn't read the config file. When the API isn't on port 8080 or needs
a token, say so:

```bash
orchestron tui --url http://127.0.0.1:8090 --token "$TOKEN"
```

Every flag and key is in
[Terminal interfaces](docs/USAGE.md#10-terminal-interfaces-cli--tui).

## Stack

- **Frontend:** Next.js 16 (App Router) + Tailwind + React Query + Serwist SW
- **Backend:** Fastify 5 + TypeScript, plain HTTP + REST polling
- **Storage:** File-based JSON + JSONL (atomic writes with `.bak`
  recovery — Tycho pattern) under `~/.orchestron/`
- **Subprocess model:** tmux + interactive `claude` / `codex` CLI by
  default; `claude -p` / `codex exec` only for sessions you make
  [headless](docs/USAGE.md#headless-mode-no-tmux). Both run on the CLI's own
  sign-in, so with a subscription both use its quota. An API key is billed as
  API usage in either mode
- **Auth:** Bearer token, QR-code pairing with `orchestron qr`, HTTPS via
  Tailscale Serve

## Quick start

You need Node 22 or newer, tmux 3.2+ and a signed-in `claude` CLI.

```bash
git clone git@github.com:adinovri/agent-hq-orchestron.git
cd agent-hq-orchestron
npm install
NEXT_PUBLIC_API_URL=http://127.0.0.1:8080 npm run build
node apps/api/dist/server.js            # port 8080; or a systemd unit, see DEPLOY.md
cd apps/web && npx next start -p 3010   # separate terminal
```

Point your browser at `http://127.0.0.1:3010` and you're in. To add your
phone, set up a token and remote access first; see
[Pairing & mobile](docs/USAGE.md#8-pairing--mobile).

## Documentation

- **[User manual](docs/USAGE.md)** — day-to-day workflows, dashboard
  tour, CLI and TUI, MCP tools, shared notes, keyboard shortcuts.
- **[Deployment guide](docs/DEPLOY.md)** — systemd units, Tailscale
  Serve, PWA setup, upgrade path.
- **[High-level design](docs/HLD.md)** — architecture, module
  boundaries, storage schema.
- **[Tycho research report](docs/REPORT.md)** — original comparative
  study that seeded the project.
- **[E2E test plan](docs/e2e-tests/README.md)** — over 150 scenarios with
  stable ids (e.g. `SPAWN-03`), one file per feature, plus a short smoke set
  to run before a deploy. `./scripts/e2e-scenario.sh list` prints them all.

## Credits

Built on top of the design ideas from
[Tycho](https://github.com/firewalker06/tycho) (MIT, @firewalker06).

## License

MIT © 2026 Adi Novriansyah
