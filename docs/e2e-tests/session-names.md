# Session Names — E2E Test Plan

A name given to a session is its title everywhere and stands in for its id
in the CLI, the API and the MCP tools. No other session on the instance can
have it afterwards, whatever happens to the first one.

Spec: [USAGE.md § Session names](../USAGE.md#session-names)

---

## Preconditions

- Everything in [`00-setup.md`](00-setup.md).
- `instanceLabel` **unset**, unless a scenario says otherwise.
- A used name is never free again, so put something that changes per run in
  every name below: `NAME-01` uses `report-$RUN` with `RUN=$(date +%H%M%S)`.

---

## Scenarios

### NAME-01 — Spawn with a name, see it in both places

**Covers**: the name as title in the session list **and** on the session page.

**Steps**

1. Dashboard → **Spawn**. Pick `e2e-claude`, type `report <RUN>` in **Name**
   (with a space), use the *Fast prompt*, Spawn.
2. Read the top of the session page. Click the copy button next to the title.
3. Go back to the dashboard and read the card.
4. Open the details panel on the session page.

**Expect**

- The page's title is `report-<RUN>`: the space became a dash.
- The card has the same title, above the status pill.
- The details panel's Identity group starts with a `name` row.
- A session without a name has no title on its card. Its page shows **Add a
  name** in that place.

**📷 Screenshot**: `name-01-list.png` — a named and an unnamed card together.
`name-01-page.png` — the page header.

**Cleanup**: keep it for `NAME-02` to `NAME-05`.

---

### NAME-02 — Find it

**Covers**: search, and the CLI taking the name where it takes an id.

**Steps**

1. In the dashboard's search box type `REPORT <RUN>`, with a space.
2. `orch session get report-$RUN --json`
3. `orch session get "Report $RUN" --json`
4. `orch session get repor --json`

**Expect**

- Step 1 leaves the session in the list.
- Steps 2 and 3 return the same record.
- Step 4 fails with *Session not found*: part of a name never matches.

---

### NAME-03 — Claude has the same name

**Covers**: the Claude session inside being named too.

**Steps**

1. `tmux ls`, then attach read-only with the *attach* command from the details
   panel.

**Expect**

- Claude's prompt box and the terminal title say `report-<RUN>`.

---

### NAME-04 — Rename

**Covers**: rename reaching Orchestron and the open Claude session.

**Steps**

1. With the session at `idle`: `orch session rename report-$RUN summary-$RUN --json`
2. Look at the dashboard, and at the attached Claude.
3. `orch session get report-$RUN --json`
4. Send a prompt that takes a minute and a second one behind it. While the
   first runs, rename the session to `busy <RUN>`, then to `summary <RUN>` again.

**Expect**

- The card and the page show the new name on their next refresh.
- Claude's prompt box shows it too, unless the command reported
  `renamePending: true`.
- Step 3 fails and says what the session is called now.
- Step 4: both renames report `renamePending: false`, Claude's prompt box
  follows at once, the status stays `running`, and both prompts are answered.

---

### NAME-05 — A name is used once

**Covers**: uniqueness surviving an archive, a rename and a deleted record.

**Steps**

1. Spawn another session, named `summary <RUN>`.
2. Archive the first session and try again. Delete its record and try again.
3. Try `report <RUN>`, the name it had before the rename.

**Expect**

- Every attempt is refused with HTTP 409, in the dialog, which stays open with
  what you typed.
- No session is created.

**Cleanup**: none left.

---

### NAME-06 — Machine prefix

**Covers**: `instanceLabel`.

**Steps**

1. Set `"instanceLabel": "lab"` in the E2E `config.json` and restart the API.
2. Open the spawn dialog and read the hint under **Name**. Spawn as `box <RUN>`.
3. `orch session get box-$RUN --json` and `orch session get lab-box-$RUN --json`

**Expect**

- The hint says that `lab-` goes in front, and the session is `lab-box-<RUN>`.
- Both lookups find it.

**Cleanup**: Kill, Delete record, remove `instanceLabel`, restart the API.

---

### NAME-07 — Rename from the page

**Covers**: the pencil, the button for unnamed sessions, and every refusal
saying why.

**Steps**

1. On the page of a named session at `idle`, click the pencil next to the
   title. Type `page <RUN>` and press Enter.
2. Open the dialog again and look at **Save** before typing anything.
3. Type a name another session has or had, Save. Then type `1abc`, Save.
4. Ask for something that takes a minute, and rename while it runs.
5. On a session without a name, click **Add a name** and give it one.
6. Attach to a session, type some text into Claude's input box without sending
   it, and rename the session from the page.

**Expect**

- Step 1: the dialog closes and the title is `page-<RUN>`, on the card too.
- Step 2: the present name is filled in and **Save** is greyed out.
- Step 3: the dialog stays open with what you typed and the server's reason:
  already used, or invalid. The title does not change.
- Step 4: the title changes, and Claude goes on with its answer.
- Step 5: the name becomes the title. If the server allows Remote Control, its
  button is no longer greyed out.
- Step 6: the title changes, and a notice says that Claude shows the old name
  until the next reopen. Your text is still in the box.

**📷 Screenshot**: `name-07-dialog.png` — the dialog with a refusal.

**Cleanup**: Kill, Delete record.
