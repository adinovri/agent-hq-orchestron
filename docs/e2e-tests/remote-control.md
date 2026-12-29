# Remote Control — E2E Test Plan

A switch per session, beside keep awake. On, claude.ai, the Claude app and
your other Claude sessions can prompt the session. Off, only Orchestron can.

These scenarios connect real sessions to a real claude.ai account, and the
conversation is stored there while connected. Use the *Fast prompt* and
nothing private.

Spec: [USAGE.md § Remote Control](../USAGE.md#remote-control)

---

## Preconditions

- Everything in [`00-setup.md`](00-setup.md).
- `"enableRemoteControl": true` in the E2E `config.json`, API restarted.
- Claude Code in the project's config dir is signed in with a claude.ai
  account, not an API key.
- Claude Code asks once per machine to approve Remote Control. Run
  `claude --remote-control` by hand there first and answer it, except for
  `RC-07`.
- As in [`session-names.md`](session-names.md), change the names on every run.

---

## Scenarios

### RC-01 — Switch it on and off from the page

**Covers**: the button, and the conversation surviving the restart.

**Steps**

1. Spawn a named tmux session in `e2e-claude`. Wait for `idle`.
2. Click the radio-waves button beside the padlock.
3. Wait for the chip, then open claude.ai → Code and look for the name.
4. Send a prompt from there that asks what your first message was.
5. Back in the dashboard, click the button again.

**Expect**

- The chip goes `remote: starting` → `remote: connecting` → `remote`. The card
  on the dashboard shows `remote`.
- claude.ai lists the session under the same name, once.
- During step 4 the status is `running`, then `idle` or `needs_input` again.
  The answer shows that the conversation carried on.
- After step 5 the chip is gone, claude.ai can no longer prompt the session,
  and a prompt from the dashboard still works.

**📷 Screenshot**: `rc-01-connected.png` — the header with the chip and button.

**Cleanup**: keep it for `RC-02`.

---

### RC-02 — `session connect`

**Covers**: one command from any state to reachable, and a person's *off*
being respected.

**Steps**

1. `orch session connect <name> --json` on the session from `RC-01`, which was
   switched off.
2. `orch session metadata <name> --remote-control true`, then `connect` again.
3. Archive the session, then `connect`.

**Expect**

- Step 1 is refused: it was switched off.
- Step 2 reports `connected`, without restarting a session that already is.
- Step 3 opens the same conversation again and reports `connected`.
- Steps 2 and 3 give the `remoteSessionId` before any prompt, also with a custom
  status line that leaves no room for Claude's own indicator.

---

### RC-03 — It waits its turn

**Covers**: the switch never cutting work short.

**Steps**

1. Ask for something that takes a minute, and flip the switch while it runs.
2. Ask Claude to start `sleep 180` in the background and end its turn. The
   status is `busy`. Flip the switch.

**Expect**

- Both times the chip says `remote: pending` and the work finishes.
- In step 1 it takes effect when the turn ends, in step 2 within about a minute
  after the `sleep` is done, also when keep awake is on.

---

### RC-04 — It stays awake

**Covers**: no idle sleep while on.

**Steps**

1. With keep awake **off** and Remote Control **on**, leave the session alone
   for longer than `idleTimeoutMs`.
2. Switch Remote Control off and wait again.

**Expect**

- It stays `idle` in step 1 and goes to `sleeping` in step 2.

---

### RC-05 — Where it is not offered

**Covers**: the button and the checkbox matching what the server accepts.

**Steps**

1. Look at a session without a name, a headless one, a Codex one, a fork and a
   finished one.
2. In the spawn dialog, untick *Use tmux*; pick a Codex project; clear **Name**.
3. Set `enableRemoteControl` to `false`, restart the API, look again.

**Expect**

- The page of the unnamed session shows the button greyed out, and its tooltip
  says a name is needed. The others have no button.
- The checkbox disappears for headless and Codex, and is greyed out without a
  name.
- With the setting off, no button, chip or checkbox is left.

---

### RC-06 — A message from another Claude session

**Covers**: the reason this exists: reaching a session by name.

**Steps**

1. From another Claude Code session on the same account, send the connected
   session a harmless request.

**Expect**

- It arrives without waiting for an approval, the session answers, and its
  status in Orchestron followed along.

---

### RC-07 — First use on a machine

**Covers**: Orchestron leaving Claude's own approval to a person.

**Steps**

1. In a Claude config dir that never used Remote Control, switch a session on.

**Expect**

- If Claude asks for an approval, nothing answers it. The session ends as
  `failed` with a message that says what to run by hand.
- If Claude doesn't ask, it connects. Which of the two it was goes in the
  report.

---

### RC-08 — "Do this in session X"

**Covers**: the `orchestron-sessions` skill.

**Steps**

1. Install the skill as in USAGE.md. In a Claude Code session on this machine,
   whose CLI points at the E2E instance, say *"open session <name>"* for a
   finished session.
2. Say it again with a name that no session has, close to a real one.
3. Say it for a session that was switched off.

**Expect**

- Step 1: it runs `session connect` once and reports the name and that it is
  connected. It does no work in the session.
- Step 2: it names the close one and asks. No session is opened or created.
- Step 3: it says that Remote Control was switched off, and leaves it off.
