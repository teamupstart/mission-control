# Mission Control in the Herdr app

Experimental. This runs Mission Control headless from inside the Herdr app (`herdr-app`, whose
terminals run in herdr-core, `hc`): requests are answered from an Inbox panel, tasks are followed
from a Sessions panel, tasks are filed from a dialog, and the daemon and Foreman status is always
in view. Mission Control stays the one place decisions are made and the Herdr app is the surface.

It has no flag of its own: it ships with **Headless mode** (`headless-mode`, a preview that is off by
default; see [Feature flags](feature-flags.md)). With Headless mode off, the inbox the panels read
answers 404, the Herdr app is not offered as a terminal, and Setup draws no panels row.

The panels are a client of the installed daemon, as the dashboard and the Claude Code mod are. The
daemon is the source of truth and decides every state, default and refusal; the panels read what it
serves and send what the person did. They have no routes of their own.

## Who does what

| Job | Owner |
|---|---|
| Decisions: questions, approvals by revision hash, receipts | The Inbox panel and the dashboard, both through `POST /api/reviews/:id/resolve`, and the Claude Code pane through `POST /dispatch/answers` |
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
checkout, `npm run herdr:install` does the same install without the dashboard or a daemon. It names
the daemon that `MISSION_PORT` and `MISSION_HOME` resolve to, so point `HERDR_APP_HOME` at a scratch
folder to try it without touching the real one. Setup can name a daemon before it starts. Setup run
from another daemon moves the panels to that one: there is only ever one.

Setup writes these files:

| File | What it is |
|---|---|
| `layouts/mission-control.json` | A copy of the shipped `main` layout with the Inbox and Sessions panels added |
| `mods/mission-control-tabs` | A copy of the shipped `sheet-tabs` bar with Inbox, Sessions and New task buttons |
| `mods/mission-control-inbox`, `-sessions`, `-new-task`, `-status` | The panels and the status bar |
| `mods/mission-control-panels/daemon.json` | The daemon the panels call: its loopback address and the path of its token file |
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
why ("Daemon down", "Foreman stopped"). The bar's top edge turns amber while the daemon answers
but its sessions cannot be read ("degraded") or it turns the panels away ("needs you": a token, the
flag, or a daemon too old for them, which reads "Update Mission Control to use this here."), and
red while the daemon does not answer. "running" opens Sessions and "needs you" opens the Inbox;
needs you counts tasks, so a task with two questions is one. A click on a dot shows its detail on
one line.

The bar is `STATUS_BAR_PX` tall (36 px). A `mission-control` layout an earlier build made holds it at
an earlier height (`EARLIER_STATUS_BAR_PX`); Setup changes only that height and keeps the rest of
the person's arrangement, and the doctor reports the old height until it does. A height the person
chose themselves is left alone.

The panels call the daemon's loopback HTTP API with `curl` through Herdr's `exec`, through the two
doors the daemon keeps. Reads of its view models (`/dispatch/inbox`, `/dispatch/residents/profiles`)
carry the token, read from the file `daemon.json` names on each call and passed on curl's stdin, as
`mctl` and the Claude Code mod read them. Everything the person does is an `/api` call with no
token, as the dashboard's are: the daemon takes a loopback request without the token as the
operator, and one with it as an agent that cannot answer for them.

The Status mod is the one poller. Every few seconds while the window shows, and every 30 seconds
while it is hidden, it reads the inbox, the dashboard's sessions and the resident roster, builds the
tree from them (`src/server/herdr-panels/source-tree.ts`) and shares it. The panels share state
through the app's `shared()` and `setShared()` under the keys `mission-control.tree`, `.health`,
`.needs` and `.focus-request`.

Setup reports the row as installed only when all five mods, the patched tab bar, the patched
layout and a `daemon.json` naming this daemon are present.

### The Sessions panel

Three tabs, each with its count: **Running** (running work, plus what waits on you, is blocked or
failed), **Backlog** (queued and shelved) and **Residents**. Ready work is finished and has no tab.
Running shows an accent dot while something waits on you, and the panel opens on the tab you used last.
The tab bar sits at the top, above the list. At the panel's foot, **New resident** (a person icon,
blue) and **New task** (a plus, green) have white text and are larger than the panel's other buttons.
A hairline separates neighbouring rows in every list.

Running is split into **In progress** and, under it, **Needs you** (what waits on you, is blocked
or failed), each with its count, so live work is never buried under what stopped.

A row leads with its harness's icon (Herdr's own `icons/claude.svg`, `codex.svg`, `gemini.svg` and
`pi.svg`), then the title, then one muted line: repository, branch, time running and cost. A task
that is working shows a spinner at the title's right end, turned natively as Herdr's agents list
turns its own, and an idle one a hollow ring. A task that waits on you says so once: its facts line
opens with `Needs you`, `Blocked` or `Failed` in colour, and its left edge is marked. A click on the
title or that line focuses the task's Herdr app terminal itself, or asks the daemon to bring another
terminal forward (`POST /api/sessions/:id/focus`, the dashboard's own). A task with no session to
show, such as an Agent SDK session, opens the dashboard.

Under that, the row lists every pull request the task opened, the primary repository's first, then
each attached repository's. A line has the state's mark (open, merged or closed, GitHub's shapes and
colours), `repo #number` and, while the pull request is open, its CI ("checks passing", "checks
failing", "checks running"). A merged or closed pull request says so instead. A click opens it in the
browser and leaves the terminal alone. The tree's `prs` come from the inbox item's `prs`, which the
daemon reads from the task's per-repository records and the session's live state.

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
and every row of the **New resident** list beside **New task**, call the dashboard's launch route
(`POST /api/residents/profiles/:id/launch`), which launches the profile with its saved settings. The
roster is the daemon's, read as `mctl resident ls` reads it.

A running resident on a loop carries the dashboard resident card's loop controls, which call the
dashboard's own routes (`POST /api/residents/runs/:runId/pause`, `/resume` and `/run-now`). Standing
by between turns, it shows "next run in 4m" with **Pause** and **Run now**. Paused, it has no next
run, so it shows **Resume** and **Run now**. Mid-turn, it shows **Pause** only. An on-call resident
has no loop to control: a message wakes it, as on the dashboard. A roster without a run id or a mode
(an older daemon's) shows no controls.

### The New task dialog

**New task** in the tab bar, the Sessions panel or `cmd-alt-n` opens a dialog with the dashboard's
choices: **Kind**, **Repo** (only outside a repository), **Agent**, **Model**, **After work** and
**When** (**Start now** or **Save to backlog**), and files the task with `POST /api/tasks`, as the
dashboard's New task does. It reads its choices once, from the dashboard's own routes: the
repositories (`/api/repos`), each agent's default model and each kind's default agent
(`/api/harnesses/config`), the model catalogs (`/api/harnesses/models`) and the published Workflows
with each kind's configured one (`/api/workflows`, `/api/workflows/config`). The kinds, their order
and which of them ask about After work are written into the mod from `src/shared/dispatch-options.ts`.

The agent on show is the kind's own default. Each agent's Model list is its catalog, led by
**Default (Opus 5.5)**, which names the model an unpinned task gets. After work leads with
**Default (Workflow name)**, the kind's configured Workflow, then **None** and every other published
Workflow. As on the dashboard, a new agent starts the Model again from Default and picking a model
pins the agent it belongs to. A new kind resets After work but keeps an agent and model the kind can
still run. What is left at its default is not sent, so the daemon resolves it when the task is
filed. Effort is not offered here; it stays on the dashboard. An agent with no catalog draws no
Model field.

## What the panels call

| Route | Token | Who | Purpose |
|---|---|---|---|
| `GET /dispatch/inbox?repo=%2A` | yes | Status | Every task's state, what needs you, the counts and Foreman |
| `GET /dispatch/residents/profiles` | yes | Status | The resident roster |
| `GET /api/sessions` | no | Status | Each task's live sessions and where their terminals are |
| `GET /api/reviews/:id` | no | Inbox | A request's decisions before it is answered, and its body for Read |
| `POST /api/reviews/:id/resolve` | no | Inbox | Answer, approve or send back a request, with the dashboard's body |
| `GET /api/plans/:id/:revision`, `.../files/:file` | no | Inbox | A managed plan's Markdown for Read |
| `POST /api/sessions/:id/focus` | no | Sessions | Bring a session's terminal forward |
| `POST /api/residents/profiles/:id/launch` | no | Sessions | Launch a resident |
| `GET /api/repos`, `/api/harnesses/config`, `/api/harnesses/models`, `/api/workflows`, `/api/workflows/config` | no | New task | The dialog's choices |
| `POST /api/tasks` | no | New task | File the task, started or to the backlog |

An answer is worded and shaped as the dashboard's forms word and shape it (`ReviewAnswer.tsx`,
`PlanDecisions.tsx`): the mod carries `formatResponse` from `src/shared/review-item.ts` in plain
JavaScript, and `test/herdr-panels-answer.test.ts` holds the two to the same output. Before an
approval is sent, the panel checks that the inbox still names the revision the person read and
that the review is still pending. A newer revision supersedes the older review, so the daemon
refuses an answer to it.

## Claude sessions inside the app

A Claude Code session started in a Herdr app terminal (the terminal sets `HC_TERMINAL_ID`) hears
`herdrAppBoard` in its registration answer when the panels are installed and Headless mode is on.
It then draws no inbox pane of its own, and `/mission-control-inbox` says the board is in the Herdr
app. If the panels go away the pane comes back as the person left it. See
[the v2 mod](headless-mode.md#the-v2-mods-notices).
