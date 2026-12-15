# Mission Control in the Herdr app

Experimental. This runs Mission Control headless from inside the Herdr app (`herdr-app`, whose
terminals run in herdr-core, `hc`): requests are answered from an Inbox panel, tasks are followed
from a Sessions panel, tasks are filed from a dialog, and the daemon and Foreman status is always
in view. Mission Control stays the one place decisions are made and the Herdr app is the surface.

It has no flag of its own: it ships with **Headless mode** (`headless-mode`, a preview that is off by
default; see [Feature flags](feature-flags.md)). With Headless mode off, every route below answers 404,
the Herdr app is not offered as a terminal, and Setup draws no panels row.

## Who does what

| Job | Owner |
|---|---|
| Decisions: questions, approvals by revision hash, receipts | The Inbox panel, the Claude Code pane and the dashboard, all through the same `POST /dispatch/answers` settlement |
| Overview and navigation: what exists, what needs me, go there | The Sessions panel |
| Fidelity | A real terminal in the Herdr app |

The Inbox panel's order is the one `GET /dispatch/inbox` returns, from the same function, so the
panel, the dashboard badge and the Claude banner never disagree about what needs you.

## The Herdr app as a terminal target

The Herdr app is a different program from the plain `herdr` multiplexer, so it has its own adapter
(`src/server/terminal/herdr-app.ts`). A space is a session, a tab a window and a core terminal a
pane. Mission Control chooses the space and tab ids it launches into, because that is the one way
to know the address of what it made at the moment it made it. A session ends by ending every
terminal labelled with its space, which works with the app's window closed. Pick it per harness in
**Settings > Terminals**, or leave the default. Setup lists `herdr-app` and `herdr-core` in the
Terminals family only while Headless mode is on.

## The panels

Setup's **Herdr app** service (`herdr-app-layout`, button **Add the Mission Control panels**)
writes the panels into the Herdr app's home, `HERDR_APP_HOME` or `~/.config/herdr-app`. From a
checkout, `npm run herdr:install` does the same install without the dashboard or a daemon; it also
writes the board key into the state home (`MISSION_HOME`). Point both variables at scratch folders
to try it without touching the real ones. Both installers use the installed Mission Control CLI.
They resolve `mctl` on the login shell's PATH, with the app shim at `~/.local/bin/mctl` as a
fallback. Setup checks `mctl herdr --help` before writing files. If the selected CLI predates
`mctl herdr`, update Mission Control and run Setup again. Re-register each existing prod or dev
profile once to switch it to the installed CLI.

Setup writes these files:

| File | What it is |
|---|---|
| `layouts/mission-control.json` | A copy of the shipped `main` layout with the Inbox and Sessions panels added |
| `mods/mission-control-tabs` | A copy of the shipped `sheet-tabs` bar with Inbox, Sessions and New task buttons |
| `mods/mission-control-inbox`, `-sessions`, `-new-task`, `-status` | The panels and the status bar |
| `mods/mission-control-panels/daemons.json` | The daemons the panels can read, one entry per install |
| `keys.json`, section `layout:mission-control` | Chords `cmd-alt-i` (Inbox), `cmd-alt-s` (Sessions) and `cmd-alt-n` (New task) |

Switch to the layout in the app (`layout.switch`, `ctrl-shift-l`). Nothing here replaces a shipped
file: the layout and the tab bar are copies, and the escape hatch `ctrl-alt-shift-escape` is never
rebound. A chord the app already uses, or one the person bound in that section, is left alone and
reported as a warning. The patchers read the shipped files and refuse, with a warning, when those
have drifted from the shape they know, so a Herdr update never leaves a half-patched layout. The
install writes each file whole and only when it changed, so running it again is a no-op.

The status bar along the bottom is drawn in the Claude band's language (`src/modv2/hooks/banner.ts`):
the dashboard's mark, **Mission Control** and the port, then `N running · N needs you`, then a
Daemon and a Foreman dot that breathe green while all is well. A dot in trouble is still and says
why ("Daemon down", "Foreman stopped"), and the bar's top edge turns amber while the daemon answers
but its tree cannot be read and red while the daemon does not answer. "running" opens Sessions and
"needs you" opens the Inbox; needs you counts tasks, so a task with two questions is one. With two
daemons registered, the prod and dev toggle on the right is the only word for the environment, and
the selected one is filled (amber for dev). A click on a dot shows its detail on one line.

The bar is `STATUS_BAR_PX` tall (36 px). A `mission-control` layout an earlier build made holds it at
an earlier height (`EARLIER_STATUS_BAR_PX`); Setup changes only that height and keeps the rest of
the person's arrangement, and the doctor reports the old height until it does. A height the person
chose themselves is left alone.

The panels never hold the daemon token. They run `mctl herdr ...` through the app's `exec`, which
reads the selected daemon's token itself, and share state through the app's `shared()` and `setShared()` under the
keys `mission-control.daemon`, `.tree`, `.health`, `.needs` and `.focus-request`. An approval the
`mctl` caller is refused (a plan or review) is answered as the board caller `herdr-board`, with a
key in `herdr-board.key` (mode 0600, compared in constant time) that the installer puts in
`daemons.json`.

Setup reports the row as installed only when all five mods, the patched tab bar, the patched
layout and this daemon's installed CLI profile in `daemons.json` are present.

### The Sessions panel

Three tabs, each with its count: **Running** (running work, plus what waits on you, is blocked or
failed), **Backlog** (queued and shelved) and **Residents**. Ready work is finished and has no tab.
Running shows an accent dot while something waits on you, and the panel opens on the tab you used last.

A row leads with its harness's icon (Herdr's own `icons/claude.svg`, `codex.svg`, `gemini.svg` and
`pi.svg`) with a state dot, then the title with one pill at the right, then one muted line:
repository, branch, time running and cost. The pill is `working` or `idle` while a task runs, and
`needs you`, `blocked` or `failed` in its place when the person owes it attention. A click on the
title or that line focuses the task's Herdr terminal, or opens it through `mctl herdr open`. A task
with no session to show, such as every task on a daemon older than the Herdr routes, opens the
dashboard.

Under that, the row lists every pull request the task opened, the primary repository's first, then
each attached repository's. A line has the state's mark (open, merged or closed, GitHub's shapes and
colours), `repo #number` and, while the pull request is open, its CI ("checks passing", "checks
failing", "checks running"). A merged or closed pull request says so instead. A click opens it in the
browser and leaves the terminal alone. The tree's `prs` come from the inbox item's `prs`, which the
daemon reads from the task's per-repository records and the session's live state. An older daemon
sends only `pr`; `mctl` then takes its state from the live session that watches it (`/api/sessions`), or calls it open when it reports checks, and lists it without a state otherwise (a merged or closed pull request of an ended session).

A task with an after-work run then shows one folded line: the Workflow, "Round 2 of 3" and the
stage it is on ("Review (2/4)"). A click unfolds it into the round meter (a pip per round the run may
take: spent filled, current ringed, the rest hollow, counted as the dashboard's meter counts them)
and a vertical pipeline: one circle per stage, joined by arrows, ticked once it passed, crossed where
it failed, ringed while it runs, numbered ahead and marked `↺ carried` when an earlier round's pass
stands. The fold is kept per task, and a run that fails or waits on you unfolds by itself even where
it was folded while healthy. Resting the pointer on a stage peeks at its steps and a press pins
them until a press outside or Escape. The overlay lists each reviewer, check or session action with
its status, and the reason when it was skipped. Steps are the dashboard ladder's own members
(`walkWorkflowStages`), so the two name and colour them alike.

The Residents tab lists the residents with a live run first (a `working`, `idle` or `paused` pill,
the model and "next run in 12m"), then the ones available to run, each with a green **Run**. Run,
and every row of the **New resident** list beside **New task**, call `mctl resident start <id>`,
which launches the profile with its saved settings. The roster comes from the tree, which reads it
as `mctl resident ls` does. Run controls for a live run (run now, pause) are not in the panel yet.

### The New task dialog

**New task** in the tab bar, the Sessions panel or `cmd-alt-n` opens a dialog with the dashboard's
choices: **Kind**, **Repo** (only outside a repository), **Agent**, **Model**, **After work** and
**When** (**Start now** or **Save to backlog**). The agents are the ones that can run the kind on
this machine, the kind's own first. Each agent's Model list is its shipped catalog, led by **Default
(Opus 5.5)**, which names the model an unpinned task gets. As on the dashboard, a new agent starts the
Model again from Default and picking a model pins the agent it belongs to. A new kind resets After
work but keeps an agent and model the kind can still run. What is left at its default is not sent,
so the daemon resolves it when the task is filed. Effort is not offered here; it stays on the
dashboard. A daemon that does not list the models draws no Model field.

### Labelled installs

`MISSION_HERDR_APP_LABEL` gives an install its own names, layout and `daemons.json` entry, so two
daemons can share one Herdr app. An unlabelled install is `prod`. The dev stack uses `dev`:
`npm run dev:headless-mode -- --herdr-app` turns on Headless mode, sends Claude workers to the Herdr
app and adds "Mission Control (dev)" beside `prod`; pick it in the status bar. Each profile
runs the installed CLI with its own daemon port and state directory, so both profiles can use the
same executable. The dev stack needs an installed CLI that supports `mctl herdr`.

## Routes and `mctl herdr`

All behind `headless-mode`, under the daemon token:

| Route | `mctl herdr` | Purpose |
|---|---|---|
| `GET /dispatch/herdr/tree` | `tree` | The tree: Needs you and sessions by group. `?since=<seq>` long-polls up to 50 seconds, and `seq` changes only when the content does |
| `POST /dispatch/herdr/answers` | `answer` | Settle a request as the board caller |
| `GET /dispatch/herdr/requests/:reviewId` | `request` | The full text of one request |
| `POST /dispatch/herdr/sessions/:id/open` | `open` | Show a session's terminal in the app |
| `POST /dispatch/herdr/options` | `options` | The New task pages: repositories, workflows, agents and models |
| `POST /dispatch/herdr/tasks` | `file` | File a task without a home session |

Filing goes through the same checks as a home-dispatched draft, so a refusal reads the same (for
example, a `ship` task refused for Live delivery trust). Terminal access sits behind the
`herdr-panels/terminals.ts` seam, so the dispatch code never imports the terminal backends.

### Against an older Mission Control

When the daemon predates the `/dispatch/herdr` routes, the installed `mctl herdr`
falls back to what every headless daemon serves: the tree and a request's text come from
`/dispatch/inbox`, and Foreman in `mctl status --json` comes from `/api/foreman/status`. Requests
show as answered in the dashboard (no inline buttons), sessions are not listed, and answering
inline, opening a session, the New task form and its options, and report that Mission Control needs
updating. A run's pipeline is read as the dashboard reads it
(the task's session from `/dispatch/sessions`, its newest run from `/api/workflow-runs?session=`,
and the run's detail), because the older inbox sends stages only for an open run and a finished run
would show none. Rounds read `Round 1 of 15`, the repair budget itself. Residents come from the roster route behind `mctl resident ls` (`/dispatch/residents/profiles`)
when the daemon has it, with live status, next run and a working Run. A daemon older than that lists
the profiles from `/api/residents/profiles`, all as available, and launching one reports that
Mission Control needs updating. A daemon that has the routes never takes this path.

## Claude sessions inside the app

A Claude Code session started in a Herdr app terminal (the terminal sets `HC_TERMINAL_ID`) hears
`herdrAppBoard` in its registration answer when the panels are installed and Headless mode is on.
It then draws no inbox pane of its own, and `/mission-control-inbox` says the board is in the Herdr
app. If the panels go away the pane comes back as the person left it. See
[the v2 mod](headless-mode.md#the-v2-mods-notices).
