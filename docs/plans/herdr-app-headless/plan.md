# Herdr app headless mode, rebuilt on main

Status: implemented on this branch; see docs/herdr-app.md for the shipped behavior. Branch `feat/herdr-app-headless`, cut from `origin/main`.
This replaces two unmerged branches, `feat/herdr-headless` (80 commits, 282 behind main, does not merge
cleanly) and `feat/herdr-panels` (stacked on it). Neither was pushed. Use them as a reference only:
read their code with `git show <branch>:<path>`, port what still fits, and do not merge either.

## Revision: the panels are a thin client of the installed daemon

Decided after the first build, when the panels showed the installed daemon as degraded: that
daemon has no `/dispatch/herdr/*` routes, so the tree read failed while the daemon was up. The
panels are now a client of the daemon as the dashboard and the Claude Code mod are, and the daemon
is the one source of truth. This supersedes items 3 to 7 and 10 below, the Daemons row and the
`mctl` constraint.

- **One daemon.** Setup writes `mods/mission-control-panels/daemon.json` (`{version: 1, url,
  tokenFile}`) for the daemon that ran it. There is no labelled install, no prod and dev toggle, and
  no `npm run dev:headless-mode -- --herdr-app`. An earlier build's `daemons.json` is removed.
- **No routes of their own.** `/dispatch/herdr/*`, `HerdrTreeSchema`, the board key and
  `mctl herdr` are gone. The panels work against a daemon that predates them.
- **Reads.** The Status mod polls `GET /dispatch/inbox?repo=*` and `GET /dispatch/residents/profiles`
  with the token, and `GET /api/sessions` without it, and builds the tree in the mod
  (`source-tree.ts`). Needs you is the inbox's own list, so the panel, the badge and the banner
  cannot disagree.
- **Actions.** Every write is an `/api` call with no token, which the daemon takes as the
  operator's: `POST /api/reviews/:id/resolve` with the dashboard's body (the mod carries a copy of
  `formatResponse`, pinned by a parity test, and checks the revision before an approval),
  `POST /api/sessions/:id/focus`, `POST /api/residents/profiles/:id/launch` and `POST /api/tasks`.
- **New task** offers Agent, Model and After work from `/api/harnesses/config`,
  `/api/harnesses/models`, `/api/workflows` and `/api/workflows/config`. The kind tables are
  generated into the mod from the TypeScript sources.

[docs/herdr-app.md](../../herdr-app.md) lists every route the panels call.

## Goal

An operator who works in the Herdr app (`herdr-app`, whose terminals run in herdr-core, `hc`) runs
Mission Control headless from inside it. Every Mission Control request is answered from a persistent
Inbox panel, every task is followed from a persistent Sessions panel, tasks are filed from a dialog,
and the status of the daemon and Foreman is always visible. Mission Control stays the one place
decisions are made, and the Herdr app is the surface. All of it is experimental and sits behind one
preview flag, `herdr-workers`, which requires `headless-mode`.

## The rule that shapes everything

Each surface does the job it is best at, and no job is built twice.

| Job | Owner |
|---|---|
| Decisions (questions, approvals by revision hash, receipts) | The Inbox panel, the Claude Code pane and the dashboard, all through the same `POST /dispatch/answers` settlement |
| Overview and navigation (what exists, what needs me, go there) | The Sessions panel |
| Fidelity | A real terminal in the Herdr app |

## What main already has, so do not rebuild it

- The v2 Claude Code mod: launcher, Task details with agent, model and After work on the chip (#2205),
  the banner, `/mission-control-dispatch` (#2202), `start_dispatch` with agent and model.
- One flag for the launcher and shortcuts, `headless-mode` (#2231). Do not reintroduce `modv2-launcher`
  or `modv2-keys`.
- The Needs you rule (#2206): list only what a person owes, using the dashboard's rule. The Herdr tree's
  `needsYou` must use the same function as `GET /dispatch/inbox`, so the panel, the badge and the banner
  never disagree. Write a test that pins this.
- `src/server/terminal/herdr.ts`, the adapter for the plain `herdr` multiplexer (pane env `HERDR_ENV=1`).
  The Herdr app is a different program and needs its own adapter.

## What main lacks and this branch must add

Measured against main: it has no `herdr-workers`, `herdr-app`, `HERDR_APP_HOME`, `HC_TERMINAL_ID`,
`/dispatch/herdr`, `HerdrTreeSchema`, board key, `mux-presence` or `mctl herdr`.

1. **The Herdr app adapter**, `src/server/terminal/herdr-app.ts` and `herdr-app-client.ts`. It speaks
   JSON-RPC to the core through `hc connect` and drives the app through `herdr-app do`. It validates every
   response with a schema, finds `hc` and `herdr-app` on `PATH` or `~/.local/bin` or at
   `MISSION_HERDR_CORE_BIN` and `MISSION_HERDR_APP_BIN`, and is a preview backend declared in
   `src/shared/terminal-previews.ts` so it is absent from the chooser, Setup and dispatch until the flag is on.
   Port it from `feat/herdr-headless` (`src/server/terminal/herdr-app*.ts`).
2. **The flag**, `herdr-workers`, in the feature flag registry, documented in `docs/feature-flags.md`.
3. **The tree**, `src/shared/herdr-tree.ts` and `GET /dispatch/herdr/tree?since=<seq>`, a long poll of up to
   50 seconds. Rows: `needsYou[]` (each with its `request`: question, plan, review or dashboard) and
   `groups[].tasks[].sessions[]` with `label`, `line`, `afterWork`, `stages`, and the terminal or argv to open.
   Add what the panels need and the old tree lacked: `changedAt` and `branch` per task, and a waiting-since
   per request, so ordering does not depend on the daemon's incidental order.
4. **Answering behind a board key.** The answers route refuses plan and review approvals from `mctl`, so the
   panels answer as their own caller. The daemon keeps a random key (`herdr-board.key`, mode 0600, made once)
   and `POST /dispatch/herdr/answers` settles through the same `answer()` as the Claude pane, as caller
   `herdr-board`. Wrong or missing key is refused.
5. **Reading a request.** `GET /dispatch/herdr/requests/:reviewId` serves a plan's or review's Markdown, read
   only. `mctl herdr request <review> --json` prints `{title, text}` and exits 0. Do not hold the process open.
6. **`mctl herdr`**: `tree [--since n]`, `answer --key`, `request`, `open <session>`, `options`, `file`. Failures
   print `{ok:false, reason, error}` on stdout and a sentence on stderr; reasons are `unreachable`, `token`,
   `preview-off`, `unreadable`, `other`.
7. **Filing without a home session.** `POST /dispatch/herdr/options` (question pages for a cwd, kind and agent)
   and `POST /dispatch/herdr/tasks` (`{kind, repo?, words, workflowId?, agent?, model?, when:"now"|"backlog", cwd?}`
   returning `{ok:true, taskId, started}`, 409 with the taskId when a start is refused). Origin is `mctl`.
   Reuse main's draft and options code (`home-dispatch/{options,drafts}.ts`); do not fork it.
   Check whether `/dispatch/dispatch-options` still waits on model discovery on main; if it does, serve the
   catalog without waiting (the old branch did this as `peekCatalog`).
8. **Session registration** says whether the panels are installed, so a Claude session in a Herdr app terminal
   does not draw its own right-hand inbox pane beside the panels.
9. **`mctl status --json`** carries Foreman's presence beside the counts, and prints a reason when the daemon is down.
10. **Labelled installs.** `MISSION_HERDR_APP_LABEL` (for example `dev`) gives a labelled install its own `daemons.json`
    entry, so the dev stack and the installed app can sit side by side.

## The panels (the product)

Setup's button, "Add the Mission Control panels", installs these into the Herdr app home (`HERDR_APP_HOME`,
else `~/.config/herdr-app`). Nothing is written without that click; the operator's other layouts and keys are
never edited.

| Piece | Behavior |
|---|---|
| Layout `mission-control` | A clone of Herdr's `main` layout with `inbox` and `sessions` added to the `panel-body` stack beside Files and Changes, the tab bar pointed at `mission-control-tabs`, and the bottom strip made a 28 px status block. Both panels start closed. |
| Mod `mission-control-tabs` | A clone of `sheet-tabs` with Inbox (with a count badge) and Sessions buttons. The patch checks every anchor and refuses, leaving the plain layout, if Herdr's shipped file changed shape. |
| Mod `mission-control-inbox` | One flat list of every Needs you request across repos, oldest waiting first, the current repo first. The first card is open and the rest are one line. Questions: option buttons and a text field. Plans and reviews: rendered Markdown with Approve and Request changes. Keys, only when no text field has focus: digits pick an option, Enter sends typed text, `a` approves, arrows move between cards. A sent answer shows as answered at once and returns if the daemon refuses. A stale revision is refused with the daemon's words. |
| Mod `mission-control-sessions` | Sections Running, Ready, Backlog, with Done folded away. A row shows status dot, title, repo, branch, agent and model, and age. A click focuses the task's Herdr terminal (`pane.focus`), else runs `mctl herdr open`. A New task button opens the dialog. |
| Mod `mission-control-new-task` | A Herdr dialog: Kind, Repo, After work, Agent, Model, When, description. Defaults are shown. Cmd+Enter or File files it; Enter adds a line. An empty description is refused, and a daemon refusal (409) is shown in place. Kind pills show one word and every pill stays inside the dialog. |
| Mod `mission-control-status` | Always mounted, so it is the only poller (hidden panels do not render). Draws `● Mission Control :PORT · prod|dev`, a Daemon dot and a Foreman dot (green, red, gray) and a dev/prod toggle. A silent `mctl status` failure reads "Mission Control isn't running." A fresh dev daemon with no Foreman worker reads red by the documented rule. |
| Attention | A count badge on the Inbox button and the Dock icon, and a toast with a sound for a new request that the daemon marks `alert`. The panel never opens by itself. A toast click opens the Inbox on that request. |
| Daemons | `mods/mission-control-panels/daemons.json`, version 1, entries `{id,label,title,url,mctl[],key}`. The unlabelled install is `prod`. The panels, badge, toast and Dock count show only the selected daemon. Inbox cards never name the daemon. |
| Chords | A `layout:mission-control` section in `keys.json`: `cmd-alt-i` Inbox, `cmd-alt-s` Sessions, `cmd-alt-n` New task. Add only keys not already bound. Herdr has no prefix chords. |

Shared state keys (Herdr `shared()` and `setShared()`): `mission-control.daemon`, `.tree`, `.health`, `.needs`,
`.focus-request`. Mods cannot import each other, so one TypeScript source composes the shared helper (mctl runner,
daemon profile reader, tree reader) into each generated `main.js`.

## modv2 changes

- The right-hand inbox pane and the notification overlays default to off, as a new `notices` component, so
  "just the banner shows" in Claude. The poller still compares and remembers every change, so turning notices on
  later does not replay what came meanwhile. Key it off the single `headless-mode` flag and main's visibility atom.
- Remove nothing else. The launcher chip and Task details stay as main has them.

## Constraints from the Herdr app's own rules (`~/.config/herdr-app/AGENTS.md`)

- Mods are gpui-kit JavaScript: no HTML, CSS, Node APIs or `setTimeout`. `gpui-kit.d.ts` and `herdr.d.ts` in the
  Herdr app home are the truth for the API.
- Herdr rewrites its shipped layouts, mods and docs on every start, so clones go stale. Clone, never edit shipped
  files. Provide a status check that reports a stale install and Setup's button repairs it.
- Validate every mod with `herdr-app check <mod folder>`. Use `herdr-app shot` to look at the window.
- Escape hatch `ctrl-alt-shift-escape` resets the layout and keys; nothing may rebind it.
- Mods never hold the daemon token. They run `mctl` through `exec`, with the absolute `mctl` path in `daemons.json`.

## Phases (each lands with its tests; open one pull request per phase if it keeps review small)

1. **Data layer.** Adapter, flag, tree route and schema, board key and answers route, request route, `mctl herdr`
   (`tree|answer|request|open`), registration flag, `mctl status` Foreman. Tests: the route table and the
   route-surface oracle, the schema table, a test that the tree's Needs you equals the inbox's.
2. **Filing.** `options` and `file` routes and commands, the peekCatalog check.
3. **Panel mods and installer.** The generator, the five mods, the layout, tab bar and keys patchers (fixtures of
   Herdr's shipped `main.json`, `sheet-tabs/main.js` and `keys.json`, with anchor drift refusing), `daemons.json`,
   Setup's service and status, the dev stack's `--herdr-app`.
4. **modv2 notices default.** Tests for visibility and the poller.
5. **Docs and e2e.** `docs/harnesses-and-terminals.md`, `docs/headless-mode.md`, `docs/feature-flags.md`, and a
   Playwright spec for Setup's button and its installed files.
6. **Live QA** in a scratch `HERDR_APP_HOME` and scratch daemon, with screenshots read with the Read tool, then
   fix everything found.

## Verification

`npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs`, the relevant
`node --test` files, `node scripts/test-modv2-engine.mjs`, `npm run build`, `npm run smoke`, and
`npx playwright test` for the Setup spec. The earlier branch passed these except the full `npm test`, the full
e2e suite and `npm run smoke`, which were never run, and it was never checked in a real Herdr window.

## Safety rules for whoever builds this

- Never touch the person's live Herdr home, window or `herdr-core`, nor a daemon on port 7317. Live checks use a
  separate `HERDR_APP_HOME` under a scratch folder and a scratch daemon on its own port.
- Never touch the main checkout or another worktree. Do not push or merge; the owner tests by hand first.
- Commit only task files, with no agent name in a commit trailer. No em dashes in project prose.

## Open questions

- Does the Herdr app expose what a toast click and the Dock badge need on the version installed here? The old
  branch never verified them on screen.
- Should the stale-clone repair run automatically when Herdr updates, or stay a manual Setup click?
- Does the pi-headless work change the inbox pane or visibility pieces this depends on?
