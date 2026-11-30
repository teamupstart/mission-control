# Headless mode demo

Dispatch work to Mission Control, and answer what it asks, from a Claude Code session with no
dashboard open. The Claude Code mod is the display. This is a preview feature behind the
`headless-mode` flag; with the flag off nothing here is visible and every `/dispatch/*` route
answers 404. Setup, diagnostics and recovery are in [Claude-session control](headless-mode.md);
the design is `docs/plans/headless-mode-implementation/plan.md` section 0.3.

## How much of this was run

Every step below carries one of three marks. Read them before you promise anything to an audience.

- **Verified live**: seen in a real Claude Code session, on the date and version named.
- **Verified by test**: covered by `test/headless-claude-session-loop.test.ts` or the launcher tests against fakes. No real Claude Code, no model tokens.
- **Unverified**: written from the code on `main`. Nobody has run it live since the launcher merged (#1848).

What a live run last covered was the walkthrough before the launcher existed, on 2026-11-29 with
Claude Code 2.1.331 and 2.1.332, in a 170 column tmux terminal, with `/mission-dispatch` typed
by hand. The launcher's session-start dialog was verified live on 2026-11-24 on Claude Code
2.1.331 (spike S10, recorded in plan.md section 0.3). The full demo has not been run end to end
on the launcher build.

## Prerequisites

- Node.js 24 or newer, and a checkout built with `npm run build` (the mod and `mctl` come from `dist/`).
- Claude Code 2.1.329 or newer on `PATH` (or `MISSION_CLAUDE_BIN`), signed in. `claude plugin --help` must list `marketplace`.
- A running daemon: `npm start`, or the desktop app. Default port 7317; `MISSION_PORT` overrides it, and `mctl` reads the same variable.
- A git repository to demo in, with `MISSION_HOME` outside any checkout (setup refuses to stage the mod inside one).
- No tmux, herdr or dashboard window is needed.

## The demo script

Run from a terminal in the demo repository.

1. **Install the mod.** *Unverified on `main`; the install itself was verified live on 2026-11-29.*
   ```sh
   node dist/cli/mctl.mjs setup
   ```
   `mctl setup` turns the `headless-mode` flag on itself (`mctl setup --off` turns it off again), so there is nothing to switch in Settings first. Expect `ok` lines for the daemon, the flag and the mod (`installed the mod <version> at user scope`), two `step not available in this build` lines (`agents`, `codex`), then `ok doctor: all 6 checks passed`. Exit 0.
2. **Check it.** *Unverified on `main`.*
   ```sh
   node dist/cli/mctl.mjs doctor
   ```
   Expect six `ok` lines: `claude`, `daemon`, `flag`, `mod-enabled`, `mod-current`, `mod-calls`. With the flag off, `flag` fails with its fix and the exit code is 1.
3. **Open Claude Code in the repository** (`claude`), and do not type anything. *The dialog opening at session start was verified live on 2026-11-24 (S10); the dialog contents on `main` are verified by test only.* The Start dialog appears before the first prompt, with three choices: `Dispatch a task`, `Check in on my tasks`, `Work in this session`. This is the launcher; no `/mission-dispatch` was typed. It is offered only in a brand new interactive session. It is not offered on resume (`claude --continue`), `/clear` or compaction, in a non-interactive run, in a worker, in a session already offered it, or once a prompt has been typed.
   - The banner (`◆ Mission Control   ● Claude Code`, then a counts line) is not drawn above the open dialog. It appears as soon as the dialog closes (S10, verified live 2026-11-24).
   - `Work in this session`, or dismissing the dialog with Esc, sends nothing and ends quietly with no `Cancelled` line. The banner and the pane then appear. *Verified by test.*
   - `Check in on my tasks` opens the pane on Needs you. *Verified by test.*
   - The pane is drawn docked (a column beside the conversation) or inline (a boxed pane under it). Both were seen at 170 columns on the same machine in different sessions, so do not predict one from the width. The contents and keys are the same.
4. **Dispatch from the dialog.** Pick `Dispatch a task`. *Unverified live; the order is verified by test.* The dialogs follow in this order:
   1. `Kind`: `ship`, `bugfix`, `plan`, `More...` (`More...` lists `scout` and `document`).
   2. `After work`: what should happen with the result (for a scout, `None (no diff)`).
   3. `Repo`, only when the session is not inside a repository.
   4. The description. The prompt box is filled with `/mission-dispatch ` and `Type what this task should do, then press Enter.` is shown. Type the description and press Enter.
   5. The summary (`Repo`, `Kind`, `After work`, `Description`) and `Confirm` (`Start this task?`): `Start now`, `Save to backlog`, `Change something`, `Cancel`.

   After `Start now` the conversation shows `Started <task id>: <kind>, after work <choice>, in <repo>.` The new row is in Tasks within one poll (5 seconds).
5. **Dispatch from the command.** Type `/mission-dispatch` or `/mission-dispatch [kind] [what to do]`, which skips the dialogs it already has answers for. *The command itself was verified live on 2026-11-29, before the launcher existed. That run did not cover the launcher's dialog flow, and the command's Start dialog sequence (Start, Kind, After work, description, summary) is unverified live; it is verified by test only.* Example: `/mission-dispatch plan add a lint step`, pick `None` for after work, then `Start now`.
6. **Dispatch through the tool.** *Verified live on 2026-11-29, in a plain `claude` on a profile `mctl setup` had installed into.* Type exactly: `Call your start_dispatch tool now with intent now and brief: ask me which linter to use. Do not do the work yourself.` Name the tool; a loose "run this in Mission Control" makes the model do the work itself. Expect the tool line `mission-control - start_dispatch (MCP)(brief: "ask me which linter to use", intent: "now")`, the summary and `Start this task?` with `Start now` first. Press Enter. Expect `Started <task id>: ...` and the model saying it dispatched the task and did none of the work. If the model says it has no `start_dispatch` tool, see Known defect below.
7. **Keep working until a task needs you** (see "Reaching the question, the plan and the finish" below). *The glance layer was verified live on 2026-11-29.* When the task asks a question or proposes a plan: a toast (`Mission Control: "<task title>" asks a question`), the band `◆ 1 task needs you  [ 1 Open Needs you ]`, and the status line entry `⚠ mission-control: ◆ <task title> needs you`.
8. **Answer.** Press `1` (or run `/mission-dispatch inbox`). *Verified live on 2026-11-29.* Expect `<task title>`, `asks a question · now`, the question, buttons `[ 1 biome ]  [ 2 eslint ]` and `Or write an answer`. Press `2`. Expect `✓ Sent to "<task title>": eslint`, `Needs you · 0`, and the band and status entry gone. A stale question or plan revision is refused with `no such review`.
9. **Approve a plan.** *Verified live on 2026-11-29.* With the plan task in Needs you (press `1`): `<task title>`, `plan to approve · now`, the plan text, `Final bundle: [<slug>, revision N]`, `Revision <8 hex>`, `[ Approve rev <8 hex> ]` and `[ c Request changes ]`. Approval has no hotkey: press `ctrl+x tab` to focus the pane, then Enter. `ctrl+x tab` toggles focus between the prompt and the pane, so if the receipt does not appear within a few seconds, press it again and Enter again; it took three attempts once. Expect `✓ Sent to "<task title>": approve plan revision <8 hex>`, `Needs you · 0`, and the band and status entry gone.
10. **See it finish.** *Verified live on 2026-11-29, except the toast.* When the task finishes, `/mission-dispatch check` opens the pane on Tasks: `✓ <task title>  ready · now`, the stage line `start ✓ · work ✓ · review ✓ · pr ○ · merge ○`, and `Finished with no pull request.` A running task shows `● <task title>  running · 8m` with `start ✓ · work ● · review ○ · pr ○ · merge ○`. The finish toast was not captured.

### Reaching the question, the plan and the finish

Steps 7 to 10 need a task that asks, proposes and finishes. Two ways to get one:

- **Real agent (spends model tokens; not run for this document).** Dispatch a `scout` whose words ask for a decision (`ask me which linter to use`): the agent raises the question itself through Mission Control's `request_input`. Dispatch a `plan` task: the agent files its plan for approval itself. A scout finishes when its agent submits its report.
- **Fixture agent (no tokens).** `e2e/fixtures/fake-claude.mjs` is a stand-in task agent. It raises a question when it is sent the exact message `ask me which linter to use`, which was run live on 2026-11-29. It has no trigger that files a plan, so a plan approval (step 9) needs the real agent above; the fixture cannot reach it.

  1. A scratch state directory and an authenticated scratch profile, so nothing touches your own Claude setup:

     ```sh
     W=$(mktemp -d)                                   # everything below lives in $W
     mkdir -p $W/home/Library $W/state $W/repo
     ln -s "$HOME/Library/Keychains" $W/home/Library/Keychains   # reuses your existing sign-in, read-only
     echo '{"hasCompletedOnboarding": true, "theme": "dark"}' > $W/home/.claude.json
     git -C $W/repo init -q -b main && git -C $W/repo commit -q --allow-empty -m init
     cp e2e/fixtures/fake-claude.mjs $W/fake-claude && chmod +x $W/fake-claude   # no extension: it must run by its shebang
     ```

  2. A daemon on a spare port with the fake as its task agent (the real `node`, not a version-manager shim, must be first on `PATH` because the fake starts with `#!/usr/bin/env node`):

     ```sh
     HOME=$W/home MISSION_HOME=$W/state MISSION_PORT=7397 MISSION_WORKSPACE_DIRS=$W MISSION_CLAUDE_BIN=$W/fake-claude \
       node dist/server/index.mjs &
     ```

  3. Install the mod into the scratch profile as a person would. `mctl setup` also turns the flag on:

     ```sh
     HOME=$W/home MISSION_HOME=$W/state MISSION_PORT=7397 node dist/cli/mctl.mjs setup
     HOME=$W/home claude plugin list      # expect: mission-control@mission-control, Scope: user, Status: enabled
     ```

     `MISSION_CLAUDE_BIN` points at the fake for the daemon only. Setup must find the real `claude`, so unset it for this command if your shell exports it.
  4. Start Claude normally in the scratch repository (no `--plugin-dir`). Accept the folder-trust prompt with "Yes, I trust this folder" (its default is "No, exit"):

     ```sh
     cd $W/repo && HOME=$W/home MISSION_HOME=$W/state MISSION_PORT=7397 MISSION_API_TOKEN_FILE=$W/state/token claude
     ```

     `MISSION_API_TOKEN_FILE` must name this daemon's token: a Mission Control agent shell exports its own, and without the override the mod says `Mission Control refused this session's token`. To script the session, use a tmux pane: `tmux new-session -d -x 170 -y 46`, `tmux send-keys`, `tmux capture-pane -p`.
  5. Cause the question and the finish. The fake speaks only when it is sent its exact trigger:

     ```sh
     TOKEN=$(cat $W/state/token)
     # find the new task's session after you start a task (ids look like sdk:<uuid>)
     curl -s -H "x-harness-token: $TOKEN" localhost:7397/api/sessions
     # a scout asks its question
     curl -s -X POST -H "x-harness-token: $TOKEN" -H content-type:application/json \
       localhost:7397/api/sessions/<sdk:uuid>/send -d '{"text":"ask me which linter to use","submit":true,"origin":"human"}'
     # the fake cannot submit a scout report, so finish the scout as an operator would
     curl -s -H "x-harness-token: $TOKEN" localhost:7397/api/tasks                # find the task whose intent mentions the linter
     curl -s -X POST -H "x-harness-token: $TOKEN" -H content-type:application/json \
       localhost:7397/api/tasks/<task id>/complete -d '{"outcome":"Chose eslint.","confirmIncompleteScout":true,"requireStopped":false}'
     ```

  A fixture task never finishes by itself, so it stays `running` until the operator complete call.

### Check the daemon side with no Claude session

The dispatch steps are plain HTTP against the daemon, which is how the mod talks to it. The token is in `<state dir>/token`; every call sends `x-harness-token` and `x-harness-surface: mod`. *Unverified on `main`; the shapes are from the 2026-11-29 run, so check them against `src/shared/home-dispatch.ts` before relying on them.*

```sh
# register a home session (clientVersion is the MOD version, not Claude's)
POST /dispatch/sessions        {"sessionId":"demo","harness":"claude","cwd":"<repo>","clientVersion":"<mod version>","source":"startup","entrypoint":"cli","interactive":true,"beforeFirstPrompt":true,"launcherDisabled":false}
GET  /dispatch/inbox?session=demo
POST /dispatch/drafts          {"sessionId":"demo","kind":"scout","words":"...","intent":"now"}
POST /dispatch/drafts/<id>/confirm   {"sessionId":"demo","choice":"start"}      # or "backlog"
POST /dispatch/answers         {"action":"answer","sessionId":"demo","taskId":"...","reviewId":"...","option":"eslint"}
```

`kind` is one of ship, scout, plan, pipeline, chat, bugfix, document, resident. Expect the inbox to list the task as `running`, then `waiting` with a `pending` question and the id in `needsYou`; the answer returns `{reviewId, taskId, sent, at}` and the item leaves `needsYou`.

## Reset

*Unverified on `main`.*

```sh
claude plugin uninstall mission-control@mission-control --scope user
claude plugin marketplace remove mission-control
rm -rf "<state dir>/mod"
node dist/cli/mctl.mjs setup --off      # optional: turn the flag off again, with the daemon running
```

Then cancel or delete the demo tasks from the dashboard. Running `mctl setup` again reinstalls from scratch. To rehearse on a clean profile without touching your own, run the daemon and `mctl` with `HOME` and `MISSION_HOME` pointed at an empty directory and a spare `MISSION_PORT`; put the real `node` directory first on `PATH`, because version-manager shims (asdf, nvm) fail with exit 126 under a changed `HOME`.

## Known limits

Deferred, by design (plan.md 0.1 and 0.2):

- The Workflows and Residents tabs, chat, follow and transcripts. `POST /dispatch/tasks/:id/send` answers 501.
- Codex readiness and fail-fast, subagents, `mctl` reads and `mctl run`/`mctl claude`, app packaging of the mod, full docs.
- The Tasks view shows tasks started from Claude home sessions in this repository, not every task the dashboard started (plan.md 0.4c).
- `mctl setup` does not start the daemon or install the Foreman service.

Observed rough edges, from the 2026-11-29 run:

- The pane's Tasks tab lists running and ready tasks only; a failed or backlog task does not appear.
- The ready row says `Finished with no pull request.` and does not show the outcome text.
- The banner counts (`1 running | 0 waiting on you`) are those at session start and do not refresh.
- In one session the pane drew inline and in another, at the same width, it docked; why was not investigated.

Known defect: the `start_dispatch` tool is not registered for anyone whose Claude config already has an MCP server named `mission-control`, which is what Mission Control's own agent integration installs. The engine names the tool server after the plugin, so the mod's `$.tool.register` is refused with `the session already has an MCP server named "mission-control"` (visible only in `claude --debug-file`), `/mission-dispatch` still works, and the model answers that it has no `start_dispatch` tool. For the demo, start Claude with `--strict-mcp-config` so the other MCP servers are ignored in that session.

Not exercised live: the finish toast, a demo on your own Claude profile, and anything on the launcher build marked unverified above.

## Automated proof

```sh
node --test --import ./test/setup-state.mjs --import tsx test/headless-claude-session-loop.test.ts
```
