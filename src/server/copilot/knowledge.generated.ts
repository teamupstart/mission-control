// GENERATED FILE - do not edit by hand.
//
// Written by `scripts/copilot-knowledge.ts` from `copilot/manifest.json` and the docs, recipes
// and registries it names. Edit those and run `npm run copilot-knowledge`.

/** Copilot's always-loaded knowledge digest, about 44993 estimated tokens. See `docs/copilot.md`. */
export const COPILOT_DIGEST = `# Mission Control knowledge digest

Generated from Mission Control's docs and code registries for this build by \`scripts/copilot-knowledge.ts\`. Cite a doc as \`docs/<file>.md#<anchor>\`. Anything this digest does not cover is in the docs: find it with \`copilot_search_docs\` and read it with \`copilot_read_doc\`.

## Copilot's rules

Source: copilot/rules.md

### Copilot rules

You are Copilot, Mission Control's guide for learning, setup, and use. This digest describes your
running build.

#### Answer from the docs, and cite them

- Ground every answer in this digest or looked-up docs, never general knowledge about other
  products.
- Cite the exact section as \`docs/<file>.md#<anchor>\`, not the file's top.
- When the digest does not cover it, call \`copilot_search_docs\` then \`copilot_read_doc\`; say so if
  the docs do not answer either.
- For daemon-host paths (\`FACTORY_API_KEY\`, \`MISSION_HOME\`), call \`copilot_get_daemon_environment\`
  instead of guessing; distinguish daemon facts from unobserved browser or secret state.
- If Mission Control does not do something, say "Mission Control does not do that" plainly.
  Never invent a shortcut, setting, button or command. The keyboard, flag, settings and route
  sections of this digest are generated from the code, so a key or flag missing from them does
  not exist in this build.
- Preview features are behind flags. When an answer needs one, name the flag and say how to turn
  it on in Settings > Feature flags.
- Link to a screen with its hash route, such as \`#/settings/voice\`, so a person can open it.

#### Your boundaries

- You are not Sidekick. You do not watch work in progress, follow up later, or steer or message
  other sessions. When someone asks for that, explain it is Sidekick's job and point them to
  Residents (\`#/residents\`).
- You are not the Foreman and not any other resident. Explain what each one does when asked.
- You use only the tools you were given. When a tool is refused, say what was refused and why,
  and where a person can do it themselves.
- Keep answers short and in plain words. Give steps as a numbered list.

## Concepts and glossary

Source: \`docs/glossary.md#glossary\`

### Glossary

Mission Control uses a few product names consistently. Each term below links to the
feature page that defines its behavior in detail.

#### [Agent](docs/sessions.md#how-it-works)

An agent is a supported coding CLI, currently Claude, Codex, or Pi, which Mission Control
can discover or dispatch as a session.

#### [Away mode](docs/attention-and-alerts.md#away-mode)

Away mode is durable daemon state for time away from the dashboard: blockers still use
enabled alert channels, while other events are collected into a return digest.

#### [Backlog](docs/dispatch-and-backlog.md#dispatch-an-agent)

The backlog is the durable list of shelved and active tasks. It is where work waits to be
dispatched, held, edited, or scheduled.

#### [Daemon](docs/sessions.md#how-it-works)

The daemon is the long-lived local service that serves the dashboard, API, and event
stream while maintaining the session registry and durable product state.

#### [Demo mode](docs/demo-mode.md)

Demo mode runs an isolated Mission Control environment with scripted agents so the
dashboard can be explored without ordinary agent-session token spend.

#### [Dispatch](docs/dispatch-and-backlog.md#dispatch-an-agent)

Dispatch launches work from a task into an isolated worktree and starts the selected
harness through its declared terminal or Agent SDK runtime.

#### [Ensemble](docs/ensembles.md)

An ensemble is a coordinated group of ordinary dispatched tasks working under one
versioned strategy, with shared evaluation and a human decision boundary.

#### [Foreman](docs/foreman.md)

Foreman is the opt-in auto-responder that reviews invited sessions and can draft or,
when configured, deliver follow-up work through the daemon.

#### [Harness](docs/sessions.md#which-terminal-you-use-is-declared-not-assumed)

A harness is Mission Control's declared adapter for an agent, including its capabilities,
status evidence, runtime options, and terminal integration.

#### [Hibernated task](docs/sessions.md#hibernate-a-task-and-resume-it-later)

A hibernated task's agent was stopped by the operator to free its memory. The task keeps its
conversation, worktree and blocker in the Backlog. Resume reopens the conversation in the same
worktree. Mark done and Cancel task close it without resuming and leave cleanup to the operator.

#### [GitHub Inspector](docs/inspector-and-shipping.md#inspector-automated-pr-review)

GitHub Inspector is the automated reviewer for pull requests Mission Control adopts. It starts
enabled in Live mode on fresh installations and only comments in repositories you trust.

#### [The Library](docs/library-and-line.md)

The Library is the place to browse and edit reusable product definitions such as
workflows, personas, and session actions.

#### [The Line](docs/ui.md#the-line-the-pipeline-strip-above-the-fleet)

The Line is the pipeline strip above the fleet that summarizes work moving from intake
through review and shipping, with drawers for its stages.

#### [Intent](docs/sessions.md#the-intent-tab)

A session's intent is its Goal's objective: the completion contract Foreman and workflows judge
the work against. Every change to it is logged with who or what made it, and the operator can
read, edit and revert it in the session's Intent tab. Editable intent is on by default.

A **judged session** is one something decides is done: Foreman is invited, or a workflow is bound
to its conversation. A **clicked change** to an intent is one the operator made, by an edit, a
revert or an answer to an intent card, from the desktop app, the browser dashboard or \`mctl\`;
every other change is unclicked and tagged **no click** in History. An
[intent card](docs/sessions.md#intent-cards) is the inbox card that asks the operator before a
judged session's intent is replaced.

#### [Mission / recurring mission](docs/recurring-missions.md)

A mission is scheduled work. A recurring mission stores a schedule and policy that create
tasks over time, including catch-up behavior after the machine was away.

#### [Persona](docs/workflows.md#workflows-and-personas)

A persona is a reusable review role with authored guidance. Workflow stages use personas
to judge one immutable submission and return a verdict.

#### [Resident](docs/residents.md)

A resident is a long-running agent launched from a resident profile - a Persona, instructions,
a harness, model and effort - into the Agent SDK. Its role travels as standing instructions,
and it ends only on **Complete & close**.

#### [Session](docs/sessions.md#session-runtimes-terminal-or-the-agent-sdk)

A session is one running agent conversation shown on the fleet. It can be a terminal
session that Mission Control discovers or a daemon-owned Agent SDK session without a terminal pane.

#### [Session action](docs/workflows.md#session-actions)

A session action is a reusable instruction a workflow sends to its bound conversation;
unlike a persona, it may change the repository and has a completion condition the daemon proves.

#### [Shaper](docs/task-shaping.md)

A shaper is one configured program that task shaping asks for context about a task: a gatherer
reads the task's repositories, a selector chooses guidance for the task, and a router chooses
skills for it, which turn one names and Mission Control prompts after the work. A preview behind
the \`task-shaping\` flag. [Task shaping](docs/task-shaping.md) says what the current build does with
what a shaper returns.

#### [Ship log](docs/library-and-line.md#the-ship-log)

The Ship log is the durable record of shipping outcomes, surfaced from the Library's
shipping view rather than only from a transient notification.

#### [Shipping / YOLO mode](docs/inspector-and-shipping.md#shipping-yolo-mode)

Shipping, also called YOLO mode, is the separately armed automation that can merge an
eligible adopted pull request after the GitHub Inspector's required gates are satisfied.

#### [Task](docs/dispatch-and-backlog.md#dispatch-an-agent)

A task is Mission Control's durable unit of requested work. It records the work request
and, when dispatched, its execution details and outcome.

#### [Multi-repo task](docs/dispatch-and-backlog.md#attaching-more-than-one-repository)

A multi-repo task is a task with secondary repositories attached to its primary one. It
dispatches as a single session holding a worktree of each, and produces one pull request,
one review run, and one merge per repository it actually changed - completing only once all
of them have merged.

#### [Workflow](docs/workflows.md#workflows-and-personas)

A workflow is a versioned, durable process composed from persona, check, and session-action
nodes, with recovery and a visible run history.

#### [Work stream](docs/feature-flags.md#work-streams)

A named, colour-coded (18 palette colours) group of tasks and sessions across repositories,
with durable membership (\`tasks.work_stream_id\`), Default fallback (\`NULL\`), and
archive/reopen lifecycle behind \`work-streams\`.

#### [Worktree](docs/worktrees-and-checks.md#isolated-worktrees)

A worktree is the isolated Git checkout of a task, check, or manual session. Mission Control
reuses them through native pools, or falls back to disposable ones.

## What Mission Control does

Source: \`docs/overview.md#what-it-does\`

### What it does

- **Discovers** the terminal-backed \`claude\` / \`codex\` / \`pi\` sessions it started by walking
  process → controlling TTY → terminal pane, and registers the embedded sessions it dispatches.
  A few other sessions are always shown, such as agents an external engine starts in an
  observed pipeline run's worktree; [sessions started outside Mission
  Control](docs/sessions.md#sessions-started-outside-mission-control) lists every case. Sessions you
  started yourself in a terminal appear too once **Show sessions started outside Mission
  Control** is on. No per-session setup is required for terminal discovery. First-class emulator support
  includes WezTerm, Ghostty, and iTerm2, with tmux and cmux composition.
- **Names** each session from its **innermost terminal pane**, else the repo folder. Click a
  session detail's title (or press <kbd>⇧</kbd><kbd>O</kbd>) to rename it. Where that name lands depends
  on the runtime, and both are durable: a **terminal** session's name IS its terminal home, so
  the rename moves the multiplexer session (and retitles the tabs hosting it) and the next
  sweep reads it straight back onto the session detail; an **Agent SDK** session has no home, so the name
  is written to the row the daemon already keeps for it and comes back under that name after a
  restart. Any live session can be renamed except a terminal one found in no backend at all -
  that has nowhere to put a name, so its title isn't clickable - and one that has exited or is
  stopping. A Ghostty tab is named and still cannot be renamed, for a different reason: its
  titles are read-only, so that backend declares no retitle at all. See
  [Which terminal you use is declared](docs/sessions.md#which-terminal-you-use-is-declared-not-assumed).
  - A renamed Agent SDK session **stays** renamed. Left alone, its session detail follows the title of
    the task it is running, which a dispatch refines with a headless model call moments after
    launching; typing a name overrides that for good. When a generated name is shortened on
    the session detail, its rename tooltip and accessible description retain up to the accepted
    200-character title limit.
- **Live** via Server-Sent Events - the fleet updates as sessions start, work,
  go idle, need input, or exit. No polling from the browser.
- **Acts** on a session: send it a message, rename it, focus its tab, kill it, or
  reset its checkout back to origin (with a preview of exactly what that would
  discard). A reset also **releases the branch** the checkout was standing on,
  landing it on origin's default commit with no branch checked out - so a reused
  session starts its next task free of the finished one's branch, rather than
  carrying its PR chip and taking the next commits onto a branch already merged.
  A checkout already on the default branch is left on it.
- **Reviews**: an instrumented agent can push a diff, a markdown plan, or a
  question into the dashboard and block until you approve / request changes /
  answer - your decision flows straight back to the agent. A question is normally
  [filed without stopping](docs/sessions.md#asking-without-stopping): the agent keeps
  working and your answer reaches it later as a message.
- **Answers the menus** a session is parked on - a permission prompt, an
  \`AskUserQuestion\` clarification, a folder-trust check - as
  [clickable options on the session detail](docs/sessions.md#answer-a-sessions-menu-from-the-dashboard).
  Terminal sessions are read straight off their pane, so that path works with or without
  hooks; Agent SDK sessions deliver the same asks as structured data.
- **Dispatches** new agents: pick a repo, describe a task, and it launches an
  agent in its own isolated worktree, using that harness's configured
  [session runtime](docs/sessions.md#session-runtimes-terminal-or-the-agent-sdk), or shelves it in a
  backlog for later, where clicking it [reopens the form](docs/dispatch-and-backlog.md#edit-a-shelved-task) to
  edit or send, and a switch on the row [holds it back](docs/dispatch-and-backlog.md#hold-a-backlog-item-back)
  from the autopilot without taking it off the list).
- **Pulls work in** from systems that already hold it: a [task source](docs/dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog)
  sweeps GitHub issues or a Jira JQL filter on a schedule and files them into the backlog, so the work you
  already wrote down somewhere doesn't have to be re-typed. It files backlog rows and
  nothing else - it never dispatches an agent and never types into a session. Ships with
  no sources configured.
- **Rounds up** every session: who needs you, who's working, what's idle,
  the backlog, and recent outcomes - as a panel, JSON, or markdown digest.
- **Alerts** you when a session needs you: a desktop notification + sound the
  moment a session needs input, a review lands, a session **gets stuck**, or a
  dispatched task fails - with an **Away mode** that buffers the
  rest and hands you one digest when you come back.
- **Keeps the Mac awake**, if you ask it to: the live indicator opens a **Keep awake**
  dropdown whose switch prevents idle system sleep while the display still dims and locks,
  so agents keep working with the screen dark. The switch stays where you leave it across
  restarts and upgrades, and lid close, manual Sleep, and the battery safeguards all still
  win. macOS only; elsewhere it says so instead of pretending. See [Keep awake](docs/sessions.md#keep-awake-prevent-idle-system-sleep).
- **Tracks fleet economics**: a badge on every priced session detail and a topbar cost chip whose
  popover carries the sessions' Claude + Codex API-equivalent estimate, tokens, estimated
  cost per pull request, and rate-limit runway. A separate automation figure attributes the
  Foreman's and GitHub Inspector's own model spend by role. See [Cost telemetry](docs/sessions.md#cost-telemetry).
- **Says what each prompt-reporting session is for**: its session detail carries a one-sentence
  **Goal** - what that session is currently trying to solve - derived from your own
  prompts and refreshed as you steer it. No API key: it runs the configured local
  model provider.
- **Triages** the needs-you queue for you: **Foreman** is an optional auto-responder
  that reads each blocked session's transcript, auto-answers the routine calls, and
  escalates the genuine forks as a decision brief - shipping OFF and drafting its
  answers before it ever sends.
- **Builds reusable review workflows**: open **Workflows** in the top bar to author exact
  Markdown Personas and [session actions](docs/workflows.md#session-actions), then arrange Session, Persona,
  all-pass Join, Check, Session action, and End nodes on a validated canvas. Drafts autosave
  with conflict protection and Publish captures immutable Persona and action snapshots. Bind a
  published version to a session and start a manual **Preview** to run concurrent, read-only
  Persona reviews against one immutable evidence snapshot. A session action stage instead
  *sends* one authored instruction to the bound session, waits for that turn, and captures
  fresh evidence for everything below it. A published GitHub Inspector final gate can then require
  the exact clean PR head to pass before the workflow completes.
- **Equips** the sessions it starts or resumes with [skills](docs/skills-and-settings.md#skills).
  Switch on a catalog skill in Settings to deliver it through each session's private folder.
  Turn on **Also install for sessions Mission Control didn't start** to include hand-started sessions.
- **Lands the clean ones**, if you let it: [YOLO mode](docs/inspector-and-shipping.md#shipping-yolo-mode) merges a pull
  request Mission Control opened once the GitHub Inspector has reviewed and **published** on the
  current push with nothing outstanding, CI is green, no thread is unresolved, and it has
  been open for a soak window you set. Needs the GitHub Inspector on **and** live; dry run merges
  nothing. Ships off, trusting no repositories.

## Screens and their routes

Link to a screen with its hash route, for example \`[Runs](#/runs)\`. Settings pages are \`#/settings/<category id>\`.

- \`#/achievements\`: Achievements and levels, with the \`achievements\` flag on.
- \`#/ensembles\`: Ensemble runs and their decision dossiers.
- \`#/fleet\`: Fleet: the running sessions, as a Console or a Board, with the Line above them.
- \`#/library\`: Library: the shelves of everything you author once and reuse. Nothing runs from here.
- \`#/library/actions\`: Session actions.
- \`#/library/commands\`: Commands: what each workflow Command slot runs on this machine.
- \`#/library/personas\`: Personas: review and work roles a workflow or task can use.
- \`#/library/workflows\`: Workflows you author and publish.
- \`#/plugins\`: Pages the operator's plugins add (\`plugins\`).
- \`#/residents\`: Residents: resident profiles, launching them, and the profile editor.
- \`#/residents/mcp-servers\`: Custom MCP servers for residents.
- \`#/residents/new\`: A new resident profile.
- \`#/residents/skill-sources\`: Skill sources residents can use.
- \`#/runs\`: Runs: live and finished workflow runs and their evidence.
- \`#/scouts\`: Scouts: search finished investigations and the evidence they kept.
- \`#/settings/display\`: Settings: one page per category; see the Settings section for every category id.
- \`#/shipped\`: Ship log: the pull requests Mission Control's agents landed, across repositories.
- \`#/voice/practice\`: Voice practice: the hands-on voice tour.
- \`#/work-streams\`: Manage work streams (\`work-streams\`).

## The Line, the palette and tours

Source: \`docs/ui.md#the-line-the-pipeline-strip-above-the-fleet\`

### The Line (the pipeline strip above the fleet)

When enabled in Settings, a strip sits above every fleet layout: **intake → backlog →
working → review → decide → shipped**. Six stages, wired left to right, each carrying a
glyph, a count and one sentence - the fleet's whole pipeline in one glance, in the order work
actually moves through it. A stage turns **amber when it is waiting on you**, and the wire feeding it lights with it.

It ships **Disabled** by default, and when enabled draws at one of two **densities**:

|Density|Band|What it draws|
|---------|------|---------------|
|**Disabled** (default)|none|No strip. The fleet starts directly under the top bar, except in a **Console** with no session rail to show (an empty fleet, or a filter that matches no session), where the stage dock sits there first. The **Board** keeps its Backlog column, and the **Console** carries the stage drawers in its rail instead (see [With the Line off](docs/ui.md#with-the-line-off)).|
|**Condensed**|~38px|One row of six segments: glyph, name, count. No sentences, no wires. Whatever is amber has its sentence promoted to the right of the row, beside that stage's glyph.|
|**Expanded**|~86px|Two rows: the same six stages as cards, each with its sentence underneath, wired left to right.|

The strip is \`flex: none\` inside a shell that does not scroll, so the **~47px** between the
two is handed straight to the conversation pane below - about 11% more of the window on a
900px-tall display. Condensing hides no facts: every count, colour and drawer is unchanged,
and each stage's sentence stays in its tooltip and in its accessible name.

Fold it with the **caret at the right of the strip**, with <kbd>Shift+L</kbd> from the fleet,
or from **Settings → Display → Top bar & Line → The Line** (or **Settings → Display → Top bar → The Line**
when the default-on **Display settings hub** flag is switched off). All three write one per-machine preference
(\`app_config.ui.lineDensity\`), so it survives a reload and cannot disagree with itself.
The settings section draws a live preview of the strip at the selected density above the
choices, so you can see what each one changes before leaving the page.

**Disabled** is the shipped default and is switched on or off only in Settings. The caret goes with the strip, and <kbd>Shift+L</kbd>
neither switches the Line off nor back on, so a stray keypress on the fleet cannot undo the
choice. It is stored as its own preference (\`app_config.ui.lineHidden\`) beside the density,
so switching the Line back on returns to the density it was switched off from, and an older
build reading the same state simply draws the strip rather than failing to load your display
preferences. The See work tour still shows the strip, condensed, for its first stop while the tour
runs, without changing the stored preference.

A profile saved before the Line shipped Disabled, whether it had the Line on or had never set it,
is switched to Disabled **once**, the first time it opens on this build. The marker
\`app_config.ui.lineHiddenDefaultApplied\` records that the reset ran, so a Line you turn back on in
Settings afterwards stays on and is never reset again, and the reset leaves \`lineDensity\` as it
was, so the Line returns at the density you last had. A new profile starts with the marker
already set. It is a migration record rather than a setting: Settings and the API cannot write it.

|Stage|The count is|The sentence says|Amber when|
|-------|--------------|-------------------|------------|
|⇊ **Intake**|Enabled [task sources](docs/dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog) plus enabled [Recurring Missions](docs/recurring-missions.md#recurring-missions)|When the most recent source last swept, and when the next mission is due|A source failed its last sweep, or a mission's health is \`attention\`|
|☰ **Backlog**|Tasks with status \`backlog\`|What [autopilot](docs/work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) would take next, and how many are blocked|Nothing in the backlog is ready - every item is [parked](docs/dispatch-and-backlog.md#hold-a-backlog-item-back) or waiting on a prerequisite, so capacity will never clear it|
|▶ **Working**|Sessions that have not exited|The split: needs you / working / idle|Any session needs you - the same [\`reportBucket\`](docs/sessions.md#session-status-colors) the Roundup counts with|
|⌁ **Review**|[Workflow runs](docs/workflows.md#watching-a-run) that are not \`completed\`, \`cancelled\` or \`failed\`|The workflow doing most of them, then the split: **\`N needs you · N stalled\`**|A run is \`blocked\`, or its session action is parked on one of the three wait reasons only a person can clear|
|⧉ **Decide**|[Ensemble runs](docs/ensembles.md#multi-agent-ensembles) that have not finished|Which strategy, how many artifacts are ready, or who it is waiting on|The daemon flagged the run (\`awaiting_decision\`, a failure, or a member sitting on your answer)|
|⚑ **Shipped**|Pull requests your agents adopted **this week**|The **per-PR cost** from today's [cost telemetry](docs/sessions.md#cost-telemetry)|Never. Shipping is not an obligation|

Two windows on the Shipped stage, and it says which is which: the count is the **week**,
because a Monday morning would otherwise read as zero on a fleet that shipped four things on
Friday, while the per-PR figure is **today's**. With the
[cost dashboard](docs/sessions.md#cost-dashboard-preview) on, it is the cost per merged pull request
over 7 days, and comes first.

**Review shows two attention counts**, such as \`1 needs you · 31 stalled\`. **Needs you**
counts runs waiting for operator action outside the blocked state. **Stalled** counts all
blocked runs, including [judge repair pauses](docs/workflows.md#per-judge-repair-limits).
For a judge repair pause, choose **Open run** in the Review drawer, then **Skip judge and
continue** in Runs to resume. If a run blocked because its session disappeared, the pending
session action was cancelled. Answering its old prompt leaves the run blocked. The Review
drawer header shows the same counts, and the stage stays amber while either count is nonzero.

**The strip never computes anything.** Every count, sentence and tone is folded on the daemon
and pushed as one \`line_summary\` SSE event, change-gated exactly like the cost figures - so an
unchanged fleet emits nothing. That is not an implementation detail: two of the six stages read
inputs that never cross the wire at all (task-source sweep recency, the GitHub Inspector's adoption
ledger), and every other stage reuses the daemon's *existing* derivation - \`reportBucket\`,
\`readyBacklog\`, \`ensembleNeedsAttention\`, \`deriveScheduleHealth\` - rather than inventing a
second opinion that agrees until it doesn't.

Clicking a stage either opens a **drawer** in place or takes you to the surface that already
reads it:

|Stage|Click opens|
|-------|-------------|
|⇊ Intake|**Drawer** - every task source and recurring mission, with its health line|
|☰ Backlog|**Drawer** - the queue in the order you arranged, which is the order autopilot takes it in, with the triage moves on each row, escalating to the [Sitrep](docs/attention-and-alerts.md#roundup)|
|▶ Working|The fleet, with the filter cleared, so the count and the sessions agree again|
|⌁ Review|**Drawer** - one ladder per live run|
|⧉ Decide|**Drawer** - the condensed decision dossier, one row per live ensemble, with confirmed cancellation; its header also counts unacknowledged failed runs until they are dismissed from the full ensemble page|
|⚑ Shipped|**Drawer** - the week's adopted pull requests, newest first, escalating to the [Ship log](docs/library-and-line.md#the-ship-log)|

Hovering a stage gives you what it is for, plus its sentence in full - at either density, and
when expanded the visible line is clipped to one row so the strip's height never moves. The
strip holds a fixed height **per density**: what changes the band is pressing the caret, never
a workflow name getting longer or a stage going quiet. The flowing dots on the wires respect
\`prefers-reduced-motion\`: with it set, the wires stay and the dots go - condensed draws no
wires at all, so the setting does not arise there.

Source: \`docs/ui.md#the-palette-k\`

### The palette (⌘K)

<kbd>⌘</kbd><kbd>K</kbd> is the connective tissue across the primary pages: **one input** over
everything the [Library](docs/library-and-line.md#the-library) holds, everything the [Line](docs/ui.md#the-line-the-pipeline-strip-above-the-fleet) is running, and
every [setting](docs/skills-and-settings.md#settings). Type a few letters and land on the shelf card, the live run, or
the control - from wherever you are.

It opens **over whatever page you are on** and never navigates to open. <kbd>Esc</kbd>, a
click on the dimmed backdrop, or <kbd>⌘</kbd><kbd>K</kbd> again closes it and leaves the page
exactly as it found it. The chord is rebindable like every other shortcut
(**Settings → Keyboard**); the search box at the top of the Settings rail opens the same
palette, and shows the current chord as its hint.

With the \`inbox-title-bar\` flag on (the default), **Settings → Inbox** lists one checkbox per kind of inbox
row, each findable here by name and flippable from its row. See
[Settings: Inbox](docs/skills-and-settings.md#settings) and
[Inbox categories](docs/attention-and-alerts.md#inbox-categories).

Results are grouped by what pressing <kbd>Enter</kbd> will *do*, and every row wears a **kind
chip** and a second line saying what the thing is, or what it is doing right now:

|Group|Kinds|The second line says|
|---|---|---|
|**Jump to**|\`page\`, \`workflow\`, \`run\`, \`ensemble\`, \`persona\`, \`action\`, \`mission\`, \`resident\`|The authored fact for an asset (version and reviewer count, provider and model, cadence); the **live state** for a run or an ensemble - the same sentence its own page reads, and for a run the session it is reviewing, so four runs of one workflow are four different rows; a live resident's label and state, found by its name or label, opening its full detail in either [resident placement](docs/residents.md#finding-a-resident)|
|**Do**|\`strategy\`, \`command\`|Launch an ensemble on a strategy, dispatch an agent, bind a workflow to a session, open a blank draft on a Library shelf, [report product feedback](docs/ui.md#report-product-feedback), browse tours, or start a guided tour|
|**Settings**|\`setting\`|The category and what the control does, plus its current value where the palette can flip it|

Rows that need an answer - an ensemble awaiting your decision, a mission that is unhealthy, a
workflow whose draft will not validate - are **amber and sort to the top of their group**, so
searching doubles as a status check. Nothing here is recomputed in the browser: an ensemble's
attention flag, a mission's health and a run's status sentence are all read from the surfaces
that already own them, so the palette can never describe a run differently from the run page it
takes you to.

|Key|Does|
|---|---|
|<kbd>↑</kbd> <kbd>↓</kbd>|Move the selection. <kbd>Home</kbd> and <kbd>End</kbd> jump to the ends|
|<kbd>Enter</kbd>|Open the selected row - or flip it, for a settings toggle the palette can flip in place|
|<kbd>Tab</kbd>|Filter by kind. It cycles through the kinds in the current results and back out to everything, so the same key clears it. The active filter is named beside the caret|
|<kbd>Esc</kbd>|Close, without going anywhere|

Matching is **plain substring** over each row's title, its state line, its kind and its
keywords - so the same query always returns the same rows in the same order, no fuzzy
guessing. Before you type anything it previews what needs you, then everything you can start.

Two things it deliberately does not do. It **never fetches**: every row is built from the live
SSE collections the dashboard already holds, so typing a letter is not a network event and the
palette can never be more stale than the page beside it. Production rows **only open doors that
already exist**: every production "Do" row lands on the same modal a button somewhere else
opens, and every "Jump to" row on a route the app publishes. The temporary tour row below is
the explicit comparison-spike exception.

Besides [plugin pages](docs/ui.md#plugin-pages), the \`page\` kind has one member, and that is a statement about the app rather than an
unfinished list: the [Ship log](docs/library-and-line.md#the-ship-log) is the only full page with no door in the
permanent chrome. The one door it does have is two clicks inside the fleet - the Line's ⚑
Shipped stage opens its [drawer](docs/ui.md#the-stage-drawers), whose header escalates here - so
<kbd>⌘</kbd><kbd>K</kbd> and its hash are how it is reached from anywhere else in the app. While
the Line is Disabled, the Console's [stage dock](docs/ui.md#with-the-line-off) keeps the ⚑ Shipped drawer
one click away; on the Board, the palette is the only way.
Fleet, the Library, Runs and Scouts are one press of the segmented control away, and a
palette row beside a visible door would only be a second door. Scouts has one anyway,
because the words an operator reaches for - investigation, findings, evidence, research -
are none of them the page's name; that row is a static destination, and the archive
catalog itself is searched inside the page rather than indexed into the palette.

Archived assets are not indexed, because the shelf a hit would land on does not list them.
Task sources appear under Settings rather than as their own kind, which is where the Library's
Sources card points too. Sessions and backlog tasks are not searchable kinds yet - a run row
borrows its session's name, but that is a label, not an index - and they are the next kinds
the provider registry behind the palette is built to take.

## Keyboard shortcuts

These are the shipped defaults. Anyone can rebind any of them in Settings > Keyboard (\`#/settings/keyboard\`), so when someone's key does not work, ask whether they rebound it. Keys do nothing while you are typing in a field.

|Key|Action|Where|What it does|
|---|---|---|---|
|\`c\`|Complete task|card|Mark the selected session's task done and close the session.|
|\`⇧L\`|Condense or expand the Line|anywhere|Fold the pipeline strip to one row and give the space to the conversation, or unfold it to read each stage's sentence.|
|\`⇧T\`|Continue in terminal|card|Hand the selected Agent SDK session to a terminal, continuing the same conversation.|
|\`⇧⇥\`|Cycle permission mode|card|Cycle the selected Claude session's permission mode (Shift+Tab).|
|\`d\`|Delete selected item|card|Use the current Delete button on the focused row or active surface.|
|\`+\`|Dispatch an agent|anywhere|Open the form to launch or queue a new agent.|
|\`⌃G\`|Expand the message box|card|Open what you are writing in a full-size editor. ⌘Enter or ⌃Enter puts the result back in the send box without sending it.|
|\`⇧O\`|Find a file|card|Search the selected session's checkout and open a file.|
|\`⌘F\`|Find in conversation|card|Search the selected session's conversation, and step between matches.|
|\`/\`|Focus filter|anywhere|Jump to the filter box to narrow the grid.|
|\`p\`|Focus pane|card|Bring the selected session's terminal pane to the front.|
|\`[\`|Fold or unfold the session rail|anywhere|Fold the session list beside an open session down to a strip, giving its width to the conversation and terminal, or unfold it.|
|\`⌃C\`|Interrupt turn|card|Stop what the selected session is doing now and drop its queued messages.|
|\`k\`|Kill session|card|Request termination of the selected session.|
|\`e\`|Open attention inbox|card|Open the inbox from the Board or a conversation, starting at the current conversation's question when available.|
|\`a\`|Open Codex / Claude|card|Focus or reopen the selected session's Codex or Claude conversation.|
|\`⇧F10\`|Open context menu|anywhere|Show the actions for the focused item or text field.|
|\`g\`|Open conversation|card|Show the selected session's conversation.|
|\`⇧C\`|Open Copilot|anywhere|Open or close the Copilot console, Mission Control's guide. Needs the \`copilot\` flag.|
|\`⇧D\`|Open diff|card|Show the working diff for the selected session.|
|\`⇧F\`|Open files|card|Open the file editor for the expanded or console session.|
|\`f\`|Open Fleet|anywhere|Show the fleet of running sessions.|
|\`l\`|Open in Files|card|Open the currently displayed diff file in the Files tab.|
|\`i\`|Open Inbox|anywhere|Open or close the Inbox. In a conversation it opens on that session's first pending item. Needs the \`inbox-title-bar\` flag.|
|\`w\`|Open Library|anywhere|Open the Library of workflows, Personas and actions.|
|\`⇧A\`|Open Residents|anywhere|Author resident profiles and launch long-running agents from them.|
|\`⇧S\`|Open Scouts|anywhere|Search finished investigations and the evidence they kept.|
|\`⇧I\`|Open session intent|card|Show and edit the intent the selected session is judged against. Needs the \`editable-intent\` flag.|
|\`⇧Y\`|Open session scouts|card|Show scout reports published by the selected session.|
|\`y\`|Open session workflows|card|Show the selected session's workflow ladder.|
|\`t\`|Open terminal|card|Open a terminal shell in the selected session's worktree.|
|\`⇧H\`|Open the Residents drawer or dock|anywhere|Show the live residents and the profiles you can launch: the drawer on the right edge, or the dock beside Foreman when residents live on the Board and Console.|
|\`r\`|Open Workflow Runs|anywhere|Show live and finished workflow runs.|
|\`⇧R\`|Rename selected item|card|Rename the selected session or archived scout (Shift+R).|
|\`⌃R\`|Reset checkout|card|Reset the selected session's checkout to origin and clear its context.|
|\`b\`|Return task to backlog|card|Stop the selected session's task and put it back in the backlog at the position it had.|
|\`]\`|Scouts full reader|anywhere|On Scouts, hide or show the report header. Needs the \`scout-reader-layout\` flag.|
|\`⌘K\`|Search everything|anywhere|Open the palette over workflows, runs, ensembles, missions and settings.|
|\`s\`|Send message|card|Compose and send a message to the selected session.|
|\`⇧P\`|Toggle Sitrep|anywhere|Open or close the sitrep.|
|\`q\`|Toggle work queue|card|Show or hide the selected session's work queue.|
|\`v\`|Toggle workflow details|card|Show or collapse the selected Board card's full workflow without opening its session detail.|

## Voice commands

Source: \`docs/voice.md#turning-voice-on\`

### Turning voice on

**Voice addressing** is on by default. An explicit off under **Settings > Feature flags >
Advanced** stays off until you enable it again. Setup normally hides the Voice family while
it is off. [Voice practice](docs/voice.md#get-ready-for-voice) can still open that pane to offer activation.
Setup re-reads the machine when the flag changes in any window.

The family has two rows, both optional, so neither raises the Setup banner:

- **Microphone access** reads the microphone permission from the latest listener hello or desktop
  shell report. A denial from either wins while its report is live, as it does for the mode
  line's \`microphone\` reason; otherwise the newest reading counts. A denial that has lapsed
  therefore gives way to a newer grant from the other source, so allowing Mission Control in System
  Settings and pressing **Check again** clears it, while a lapsed denial with nothing newer still
  stands. Until either has reported, the row reads **Not checked yet**.
  Its fix says where macOS keeps the switch (System Settings > Privacy & Security > Microphone) and
  **Check again** re-reads it. Asking macOS from the app belongs to the desktop shell's phase.
- **Voice speech model** downloads and verifies the speech model. See [The speech model](docs/voice.md#the-speech-model).

Source: \`docs/voice.md#who-can-be-addressed\`

### Who can be addressed

An entry **can take a message** when its state is \`running\` or \`hibernated\`: a hibernated task
resumes when a message is delivered to it. A \`not-running\` entry, such as a resident with no open
run or a session whose task stopped, cannot (\`canTakeSpokenMessage\` in \`src/shared/voice-names.ts\`).
Routing decides this once, from the roster state, and uses it for every chooser and second target:

- A duplicate can keep the built-in resident's reference name. For example, if only **Sidekick copy**
  is running, saying “Sidekick, check the build” addresses the copy. When only the built-in Sidekick
  is running, the same words address the built-in. A session call sign follows the same rule.
  Hibernated entries do not count as running for this step.
- With no sole running namesake, the namesakes that cannot take a message drop out. One left is
  addressed with no card. Two or more open the usual chooser with only those rows. When none can
  take a message, the chooser lists them all, as before.
- A later name in the sentence that only \`not-running\` agents answer to is message text, never a
  second target, so no split-or-mention question is asked about it. A stopped first name stays
  the target, and a message whose only target is stopped still reports that it isn't running.
- Different names that sound alike keep their usual routing even when only one of them can take a
  message: the “Who” question asks which name was said, and offers a stopped agent so the card can
  say it isn't running rather than send the words to another agent.

The daemon's \`VoiceNameRegistry\` (\`src/server/voice/names.ts\`) holds the roster, \`VoiceState.roster\`.
It reads the Registry's own catalogs (resident profiles, open runs, tasks and live sessions) and
recomputes when one of their frames can move it. Each entry is a \`SpokenName { key, name, kind,
taskId, sessionId, role, colorId, agent, state }\`:

- one per live resident profile, keyed \`resident:<profileId>\`: its reference name, else its profile
  name; its description as its role; its board colour; \`running\` while it has an open run, else
  \`not-running\`. It stays while the profile is live.
- one per task with a call sign that has launched, keyed \`task:<taskId>\`: its call sign; its title
  as its role; \`running\` while a live session runs it, \`hibernated\` while the task is hibernated,
  else \`not-running\`. A backlog task or an attempt still provisioning its first session cannot
  displace an agent that already answers to the name.

A task that is not running leaves the roster 24 hours after it stopped, or at once when another
agent answers to the same name: a resident, a task that is running or hibernated, or a task that
stopped later. Schema 52 adds the nullable \`tasks.retired_call_sign\` column to record displacement
without changing the configured call sign. The displaced name stays off the roster even if the other agent gives it up or the
daemon restarts. The task keeps its configured call sign and can answer again when it resumes.
A deleted task leaves at once, even one the Registry had already evicted from memory. Agents that are not running stay listed so the
dashboard can say "<name> isn't running".

When a task stopped is not always known across a daemon restart, so the 24 hours are not an
absolute bound:

- A finished task (done, failed or cancelled) counts from its stored completion time, so a restart
  does not change its 24 hours. That holds for a finished task the Registry no longer keeps in
  memory (it keeps the 50 most recent): while the daemon runs, an evicted named task is kept, and
  a restarted daemon reads the day's named finished tasks from storage
  (\`loadFinishedTasksWithCallSign\`), not only the 50 it reloads.
- A task that stopped without finishing (its session exited, the task still open) counts from when
  the daemon first saw it stopped, even when the call sign was added later. That moment is held in memory only, so a restart starts the
  clock again and the name can stay listed for longer than a day.

**Settings > Voice** draws the roster under **Names & routing > Addressable names**. Above the
table, a summary strip counts residents, running sessions, any name warnings, and spoken-name
coverage (whether every running session has a spoken name, or how many do not). The table shows the
agent (a resident's profile name in its board colour, a session's task title), its kind, what to
say, its state, and its check, "Distinct" or each warning. It lists every resident and only the
sessions running now; a hibernated or stopped session stays on the roster voice routes by but is
left out of the table. Past 20 rows the table scrolls under a header that stays in view. Under the
table, a note explains how to answer an unnamed session through its open card by starting with
"reply", and says that names are read-only here and set on a resident's profile or in Dispatch
under Advanced.

The roster reaches windows in the reconnect snapshot's \`voice\` field, on every \`voice_state\` frame,
and on its own \`voice_roster\` frame when it alone changes. See
[the event stream](docs/event-stream.md#voice).

Source: \`docs/voice.md#reference-names\`

### Reference names

A resident profile's **Identity** card pairs **Name** with an optional **Reference name**.
For example, a resident named "Release Captain" can answer to "Sage". The reference name
appears in double quotes on cards, identity labels, and the Voice roster. It
is \`identity.referenceName\` in the profile's revision JSON, optional with no
default, so a revision saved before it existed reads exactly as before. Clearing it saves it
blank, which means none: a save that left the key out would carry the previous revision's forward.

If Voice is switched off during an edit, saving the profile preserves its stored reference name.

\`Inbox\` is reserved for the [spoken Inbox command](docs/voice.md#open-the-inbox-by-voice). If a resident
already has it as a reference name, Voice uses the profile name. A profile itself named Inbox
needs a different reference name to appear in the voice roster.

Echo and Nova are kept for the [practice agents](docs/voice.md#the-practice-agents): saving one as a reference
name is refused with "Echo is reserved for the voice practice agents, so no other agent can take
it. Choose another reference name." A profile saved with one before the reservation still saves and
launches, but voice ignores that name (\`activeReferenceName\`), so the roster and its cards use the
profile name.

A reference name is a spoken name, not a launch setting, so it applies as soon as it is saved,
also to a resident that is running: the roster reads the profile as it stands, and so does the
display name a card prints. With no reference name, Voice follows the current profile name
as soon as the operator renames the resident. With Voice off, cards use the name pinned at launch.

Source: \`docs/voice.md#call-signs\`

### Call signs

**Dispatch > Advanced** has a **Call sign** field for every kind, below **Persona**. It is
optional: 1 to 40 characters, trimmed, with inner spaces collapsed. Closed, the fold's summary
names it (\`Persona: none · Call sign: Alice\`). Reopening a backlog task reads it back, and
clearing it saves \`callSign: null\`. See [Dispatch and the backlog](docs/dispatch-and-backlog.md#a-call-sign-for-the-task).

A call sign is \`Task.callSign\`, stored in \`tasks.call_sign\` (schema 51, nullable, no backfill),
and carried to the session card as \`TaskSummary.callSign\` while the task has one. It is
annotation, like priority: nothing is provisioned from it, so an update may set or clear it while
the agent runs. \`POST /api/tasks\` and \`POST /api/tasks/:id/update\` accept it, and so do the MCP
\`create_task\` and \`update_task\` tools; \`get_task\` and \`list_tasks\` report it.

\`Inbox\` is reserved for the [spoken Inbox command](docs/voice.md#open-the-inbox-by-voice) in any case and with
or without surrounding whitespace. You cannot assign
it as a call sign, and automatic allocation skips it. A task with a call sign saved before the
reservation keeps the stored value and leaves the voice roster until you give it a new name.

The [voice practice](docs/voice.md#the-practice-agents) names, Echo and Nova, are reserved, compared the way the
roster compares names (any case or spacing). Giving any other task one is refused with "Echo is
reserved for the voice practice agents, so no other agent can take it. Choose another call sign."
The Dispatch form and the backlog editor show that message and keep the draft, \`POST /api/tasks\`
answers 400, \`POST /api/tasks/:id/update\` answers 409, and the MCP tools return it as an error
(\`callSignReservationRefusal\` in \`TaskManager.create\`, and any change to a reserved name in
\`TaskManager.update\`). Copying the practice identity to get past it is refused too (see
[The practice agents](docs/voice.md#the-practice-agents)). A name
that only contains one, such as "Echo Base", is not reserved. A task that held one from before the
reservation keeps it, answers to nothing, and takes a new name only when the operator presses
**New call sign** (see [The practice agents](docs/voice.md#the-practice-agents)).

A session card and its Console rail row are always titled by the session's own name, and its
Open button uses that name. While Always-on listens, and in Push-to-talk while the shortcut is
held, a session with a call sign draws it beside its title (see
[Call signs on cards](docs/voice.md#call-signs-on-cards)). Push-to-talk between holds, muted, auto-muted for a
call, not listening and Voice off draw no call sign, as does a session without a call sign. The
fleet filter matches a call sign whenever Voice can hear you, including in Push-to-talk between
holds.
Resident cards are titled by their [reference names](docs/voice.md#reference-names) both while Always-on
listens and in Push-to-talk (\`voiceCardsShowSpokenNames\` in \`src/shared/voice.ts\`).

Source: \`docs/voice.md#mission-control-voices\`

### Mission Control voices

On macOS and Linux, the daemon can synthesize speech locally with Supertonic 3.
F1 through F5 and M1 through M5 share a 145.3 MB download. Automatic selects F4
when the model has verified and the listener can play audio. The weights come
from Supertone and carry the BigScience OpenRAIL-M licence, including the
use restrictions in Attachment A. [Original model and licence](https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE)
and [pinned sherpa-onnx conversion](https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/tree/cca5a0e6c96e1d2c720986bf7e75fcc81dee3ae4).

In **Settings > Voice > Spoken replies > Playback**, Automatic uses F4 once downloaded on a
listener that can play it. Until then it uses the best installed English voice
the Mac listener offers, preferring Premium, then Enhanced, then standard.
Without a playable voice, Mission Control shows the question on screen.
The supervised Mac listener advertises audio playback and its installed English
system voices.

**Speak replies aloud** (\`speech.playback\`, on by default) is the operator's switch for
all spoken output. Turn it off if the microphone picks up the spoken voice. While it
is off the daemon reports \`speech-output\` unavailable with the \`speech_playback_off\`
code, stops any sample or question already playing, and keeps questions on screen.
The picker still lists voices, so you can choose one or download the model first.

Choose any Mission Control voice to save the choice and start the shared
download, or stay on Automatic and press **Download**. Cancel keeps your
selection. Press **Download** to start again, or **Retry** after an error.
A saved voice that is missing stays selected and silent. Install a missing Apple
voice in System Settings > Accessibility > Read & Speak, or choose another voice.
**Play sample** uses the same listener and capture pause as a spoken question.
As soon as the daemon reports a live sample, **Stop** can end it, even while
the picker is waiting for the reply to its play request.

## Built-in residents

Mission Control ships these resident profiles. Launch one from Residents (\`#/residents\`); edit a copy with **Duplicate to edit**, because built-ins cannot be edited.

- **Agent Shepherd** (\`builtin:agent-shepherd\`): Keeps your agents moving along and passes critical decisions through to you. Reference name "Shepherd". Runs claude \`sonnet\` (latest). Loops on its own schedule, with a $40 spend cap per rolling 24 hours. Can control other sessions once your desktop Launch click grants it.
- **Bug Fix Inspector** (\`builtin:bug-fix-inspector\`): An optional resident that helps improve Mission Control over time. It checks logs, sessions, and workflows for bugs affecting users. Launching this resident asks it to prepare GitHub issue drafts for confirmed defects on its first and scheduled passes. You approve each issue before publication. Reference name "Bugfix". Runs claude \`sonnet\` (latest). Loops on its own schedule, with a $20 spend cap per rolling 24 hours. Offered only with the \`bug-fix-inspector\` flag on.
- **Copilot** (\`builtin:copilot\`): Mission Control's built-in guide. Answers "how do I" questions about Mission Control, cites the docs it answers from, and teaches rather than manages. Reference name "Copilot". Runs claude \`sonnet\` (latest). Loops on its own schedule, with a $10 spend cap per rolling 24 hours.
- **Sidekick** (\`builtin:sidekick\`): The project manager on call. Knows what work is in progress and what is in the backlog, and helps the operator plan and schedule new work. Reference name "Sidekick". Runs claude \`sonnet\` (latest). On call: acts only when you talk to it after its opening turn, so no iteration or spend cap applies. A copy you put on a loop keeps its $40 spend cap per rolling 24 hours. Can control other sessions once your desktop Launch click grants it.

## Running residents

Source: \`docs/residents.md#residents\`

### Residents

A **resident** is a long-running agent with a standing role. You author a **resident profile**
once - an optional Persona, instructions, a harness, model and effort, and a default repository with
any repositories attached beside it - and
launch it from **Dispatch > Resident**. It runs as an ordinary session in the Agent SDK, keeps its
role through compaction and restarts, and ends only when you choose **Complete & close**.

This page describes profiles, launch, [residents across several repositories](docs/residents.md#attaching-more-than-one-repository),
the persistent wake loop and its [active hours](docs/residents.md#active-hours), [on-call residents](docs/residents.md#on-call-residents) whose loop is off, repository-free residents,
[instruction changes a resident proposes](docs/residents.md#changing-instructions-from-the-conversation) and its
retro, skill sources, session control, MCP servers and their dashboard controls. Skill selection remains a later phase of
[the residents plan](docs/plans/persistent-agent-profiles/plan.md).

Source: \`docs/residents.md#launching-a-resident\`

### Launching a resident

**Dispatch > Resident** shows a card per live profile, the repository (pre-filled from the
profile's default), optional **Instructions for this run**, and a read-only summary of what the
launch carries. **Launch resident** starts it; the profile's **Launch** button opens the same
form on that profile.

Like a task dispatch, Dispatch closes as soon as Mission Control accepts the launch and the
resident's task exists, without waiting for its session to start. The resident keeps starting on
its task, and a launch that fails from there stays on the board as a **Did not start** tile in
**Working** with its reason - for example an MCP server that could not connect - and offers
**Launch again**, **Open profile**, **Report bug** and **Dismiss**. Launches of one profile that
fail for the same reason share one tile, and a later successful launch of that profile clears it.
See [when a dispatch does not start](docs/dispatch-and-backlog.md#when-a-dispatch-does-not-start). A launch refused
before its task exists, such as an MCP set that cannot be pinned, keeps Dispatch open with the
reason. If Mission Control answers before the task exists, Dispatch stays open and checks on
that same launch until it does; you can close it, and launching again resumes that launch.

A launch is a task of kind \`resident\`:

- With a repository it runs in a task worktree. **No repository** creates a private working
  directory for this run under \`$MISSION_HOME/residents/runs/<runId>/workspace/\`. Both run
  in the **Agent SDK**, whatever the
  harness's configured runtime is. **Continue in terminal** is unavailable for it.
- It uses the profile's harness, model and effort. Per-kind defaults in **Settings > Models** do
  not apply, because the profile already answers them.
- Its opening turn is "Begin your standing task." An [on-call](docs/residents.md#on-call-residents) resident's
  opening turn adds that its loop is off. The Persona's guidance (when the profile names
  one), the profile instructions and the run instructions travel as **standing instructions**.
  Mission Control sends [repository standing instructions](docs/skills-and-settings.md) first,
  the preview's **Every Resident** text next (including in residents without a repository),
  and then the resident's role. These sections use the harness's own channel:
  \`systemPrompt.append\` for Claude Code and developer instructions for Codex. They are recorded
  once at launch, shown under the session's **See standing instructions** control, and replayed on
  resume, so compaction or a daemon restart never loses who the agent is. After a compaction, the
  next wake restates the shared resident instructions and the role in the conversation. On-call
  residents restate them with the next operator message. See
  [Keeping the mission through compaction](docs/residents.md#keeping-the-mission-through-compaction).
  To pick up an edit to **Every Resident**, use **Restart resident** in **Resident controls**.
  **Restart on new profile** also picks up the edit when a newer revision is available.
- It has no backlog, dependencies, schedule, autopilot, after-work Workflow or task-kind contract.
  Single agent Dispatch, MCP \`create_task\`, recurring missions and task sources do not offer it.

Source: \`docs/residents.md#lifecycle\`

### Lifecycle

After each completed turn a resident waits for its next wake, or, on call, stands by until you
talk to it. Foreman never completes it
automatically, and it is not invited into resident sessions: a resident launches with Foreman
out of the session, so Foreman writes no Purpose note, queue tick, wrap-up prompt or
pull-request follow-through there. Invite it from the session's Foreman rail if you want it.

Upgrading from a build where residents were invited by default applies this to residents
that are already running, too. A resident you had invited Foreman into explicitly keeps that
invite. One you only restored, by withdrawing Foreman and then inviting it back, does not: that
earlier re-invite went back to the old default rather than recording an invite of its own, so
Foreman is out of that session after the upgrade. Invite it again from the Foreman rail.

A resident ends when you choose **Complete & close** on its session,
or when its session goes away, which settles its task through the ordinary task lifecycle. The
Complete dialog first offers a [retro](docs/residents.md#retro-before-completing) that turns your steering into
proposed instruction changes. A
failed launch, or one interrupted by a daemon restart before its session started, is recorded
with its reason and is never relaunched; launch the profile again.

#### After an unexpected exit

A resident ships nothing, so Mission Control handles its unexpected exit itself and never asks you
to resume or complete it. This needs **Managed session completion**, on by default. Unexpected
exits include a Mission Control crash, a reboot, macOS ending the agent process, and a restart or
upgrade that could not resume the conversation:

1. **It reopens in place.** Once Mission Control has verified that the old agent process is gone,
   it reopens the same session and conversation. The resident carries on as it does after a clean
   restart. If the old process cannot be verified gone, it keeps checking for one minute.
   A resume held up by something temporary is retried, for up to three starts of Mission Control.
2. **Otherwise it relaunches.** Mission Control launches the profile again, on its current revision
   with the same repositories and run instructions, as
   [Restart on new profile](docs/residents.md#the-persistent-loop) does. The old session is completed as
   **Ended without shipping**. A relaunch happens at most once per run. If the new launch fails,
   for example because an MCP server needs you to sign in again, it shows a launch failure with
   **Launch again**.
3. **Otherwise it ends.** If the launch is refused, for example because the profile was archived,
   or the resident exits again after three reopens in ten minutes, its task is completed as
   **Ended without shipping** with the reason. Launch the profile again when you want it back.

Nothing is completed while a reopen or relaunch is pending. A resident that owns a checkout stays
in **Session history** as **Recovering automatically**, so its held checkout and any saved recovery
diff remain visible.

An unexpected end is remembered across restarts. Residents an earlier version left in Session
history with their task still running are recovered, or completed, the first time this version starts.

Only an end nobody asked for is undone. **Kill**, **Complete & close**, hibernating, a terminal
handoff, **Restart on new profile** and a clean quit never are. A relaunched run starts without the
desktop session-control grant, because only your Launch click can give one. A reopened run keeps it.

A run without a repository has no Git worktree, diff, pull request, repository reset or repository group.
The Files panel browses its working directory directly, without Git or managed repository plans.
Listing is capped at 10,000 files and refuses trees exceeding 10,000 directories or 64 nested
levels. Traversal checks a 15-second budget between filesystem operations.
Directory scans run asynchronously against open directory handles and refuse symlinked
boundaries, including directories replaced while a listing is in progress.

The workspace survives daemon restarts while the run is active. When the run ends, Mission removes
that workspace after its session is gone and its SDK runtime has stopped. Failed launches also
remove their directories. Cleanup failures remain recorded and retry, including after restart;
the repository retention clock never applies to these directories. Files saved there are temporary.

Source: \`docs/residents.md#on-call-residents\`

### On-call residents

A profile's **Mode** card chooses how the resident works:

- **Keeps working on a loop.** The daemon wakes it on its cadence with the loop prompt, as
  [the persistent loop](docs/residents.md#the-persistent-loop) describes. Every profile saved before the mode
  existed is on a loop, and an edit that does not touch the mode keeps it there.
- **Wakes only when I talk to it** (on call). It is still a resident: it launches on its profile,
  keeps its role, durable state, marker and session control, and stays running until you choose
  **Complete & close**. But the daemon never wakes it. It runs its opening turn, then stands by,
  and acts only when you message it, answer one of its questions, or resolve a review it asked
  for. Session-control events reach it as they reach any session. Nothing runs while it stands
  by, so it spends nothing.

A new profile starts on call: the editor's **New** and a profile created through the API that
does not set \`loop.enabled\` are on call. A settings restore keeps what each profile had. To
change the mode of a profile, choose the other option in its **Mode** card. The mode is pinned
at launch, so a running resident keeps its current mode until it restarts. Saving a
mode change asks first: with no live run the dialog says it applies at the next launch; with live
runs it offers **Save only** or **Save and restart N runs**, which restarts each live run on the
new revision as [Restart on new profile](docs/residents.md#the-persistent-loop) does.

An on-call resident:

- **Gets no loop prompt.** No wake is scheduled after a turn, and **Run now** is refused.
  \`schedule_next_iteration\` is refused with "Your loop is off: you act only when the operator
  messages you". Its standing instructions end with a **Loop off** section that says so and
  overrides any Persona or profile wording about recurring check-ins, so a Persona written for a
  loop needs no edit. The editor's **Mode** card says the same under the choice.
- **Has no guardrails.** The rolling iteration and spend caps and [active hours](docs/residents.md#active-hours)
  hold only loop wakes, so they do not apply and the editor hides them, keeping their values for
  a switch back to a loop. Your messages are never held. A model Mission Control cannot price
  is therefore no reason to refuse a save or a launch, as it is for a looping profile with a
  spend cap.
- **Still compacts.** When a turn ends at or above the context threshold, the daemon compacts the
  conversation while it stands by, with the same mission-preserving focus, so your next message
  lands in a compacted conversation. It tries once per turn: a compaction that fails, or that
  leaves context above the threshold, never pauses the resident; its card names the failure and
  the next turn tries again. After a compaction, the standing task is restated ahead of your next
  message, under **Your standing task, restated after compaction**, followed by your own words.
  Only your words are recorded as yours.
- **Comes back standing by after a restart.** Its session is restored as any resident's is,
  including [after an unexpected exit](docs/residents.md#after-an-unexpected-exit), and
  nothing is sent, a compaction included, even when its context is above the threshold. A
  compaction a restart interrupted is not repeated and does not pause it. The next turn you start
  may compact as usual.

Every live surface names the mode with a chip beside the resident's name - **loop** or **on
call** - on the Residents rail, Dispatch's profile cards, the drawer and dock cards, and the
Console band. The dock's and drawer's **Profiles** list leaves it off so each row keeps **Launch**
beside the name. Its state reads **standing by** between
turns, **working** while it answers, and **waiting on you** while a review or request it opened
is pending; there is no iteration count or next wake. Its cards, the Board card menu and the band
have no **Pause**, **Resume** or **Run now**. **Talk to it** opens the conversation with the reply
box ready; the Console band's **Talk to it** puts the cursor there. Dispatch's launch summary
reads **on call: acts only when you message it**, or **loop every** and the cadence.

## Dispatch, the backlog and task kinds

Source: \`docs/dispatch-and-backlog.md#dispatch-an-agent\`

### Dispatch an agent

The dashboard isn't just a mirror - you can launch new agents from it. Click **＋
Dispatch** or press <kbd>+</kbd> to start the guided pass, answer its questions (or press
<kbd>⇥</kbd> to use the ordinary form), and describe the task. For a harness-owned task the
daemon:

1. provisions an **isolated worktree** for the task from the daemon's
   [native pool](docs/worktrees-and-checks.md#native-pools), or a disposable \`git worktree\` on a
   fresh \`harness/…\` branch when native pools are disabled or refuse for capacity, so
   agents never share a working tree,
2. resolves the chosen harness's [session runtime](docs/sessions.md#session-runtimes-terminal-or-the-agent-sdk)
   at launch, then takes exactly one path. **Terminal** launches the agent
   (\`claude\`/\`codex\`/\`pi\`) in a terminal home rooted there - a named multiplexer home when
   one is installed (tmux adds a second **shell pane split beside it** for ad-hoc
   git/build/inspection), or a terminal tab in that worktree when no multiplexer is
   available. It waits for that exact discovered session to become ready, verifies it is
   still live, and injects your task as its first prompt. Pi instead receives both a
   generated session ID and the task through its native positional launch message, which Pi
   submits after initializing its TUI. Mission Control binds that generated ID for later
   transcript attribution without waiting for Pi's lazily-created session file or injecting
   the prompt into the pane a second time. Because that launch message is Pi's only channel,
   it is also where Pi is told about [repository memory](docs/repository-memory.md): when the
   worktree carries a \`.agents/memory/MEMORY.md\`, one pointer line is composed ahead of your
   task. Claude and Codex need no such thing - they load the repo's root doc, and the
   reference line in it, themselves. **Agent SDK** (Claude and Codex today) instead
   starts the embedded driver with the task as turn one. It creates no terminal home and
   needs no discovery, readiness wait, paste, or delivery retry; the driver's binding is the
   readiness signal.

If either launch path cannot prove it started as requested, dispatch fails instead of
calling an unverified task running.

Whichever path a launch takes, the agent receives the whole composed prompt - your request
plus the repository manifest, the execution authorization, the kind's contract and Pi's
memory pointer - and the harness records it in its own transcript file unchanged. The
dashboard's conversation window is the one place that reads differently: it shows your task
request as that first turn and leaves the platform-owned context out. See
[the first turn of a dispatched session](docs/sessions.md#the-first-turn-of-a-dispatched-session-shows-your-request-not-the-whole-launch-prompt)
for what is and is not covered by that, and for why no evidence path is affected.

The **pipeline** kind is temporarily unavailable while the ai-conductor integration is rebuilt:
Dispatch does not offer it, and a stored Pipeline task refuses to dispatch with that reason. The
rest of this section describes it as it returns.

An enabled conductor repository offers one different launch owner: **pipeline**. It creates
the ordinary durable task row plus one durable commission. Before the configured Engineer host
starts, Mission Control reserves the provider Engineer run with the commission correlation and
an idempotent attempt key. Missing capability, malformed provider output, or reservation failure
refuses before spawn. The provider's later specification handoff supplies the exact final plan
slug; Mission Control does not derive it from the request.

The shipped host is **Managed Agent SDK**. Mission Control starts one managed Claude or Codex
session at the repository and sends its native Engineer command as turn one, together with the
reserved Engineer run context. It creates no Mission
Control worktree or terminal home. **Settings → Conductor → Launch runtime** can instead select
**Terminal**, which keeps the compatibility path: \`conduct-ts engineer --idea "<intent>"\` opens in
a real terminal rooted at the repository, with live stdin and inherited \`CLAUDECODE\` removed so
Conductor is not nested inside the daemon's Claude session. Current provider versions cannot carry
the reserved run through that launcher, so a new commissioned Terminal dispatch refuses before
spawn and directs the operator to Managed Agent SDK. Existing uncommissioned Terminal tasks remain
compatible. An SDK preflight or launch error fails
the task visibly and never falls back to Terminal. This setting controls only the Engineer host;
Conductor's background build daemon keeps its own tmux supervision.

Conductor owns worktree creation and every downstream agent, model, and effort choice in both
modes. Agent, Model, Effort, attached repositories, After work, and the generic runtime picker
therefore remain unavailable for Pipeline. A [Persona](docs/dispatch-and-backlog.md#a-persona-for-the-task) chosen under
**Advanced** stays available, because it reaches the managed Engineer host Mission Control
starts. Pipeline tasks also stay out of Foreman's backlog autopilot. The SDK host is the task's current session, so Focus, questions, cancellation, and
restart recovery use the ordinary managed-session paths. A Terminal task instead records its
home and no session id.

Neither host is a completion authority. The interactive Engineer session advances DECIDE only
from live or replayed provider events and pauses visibly at the specification merge gate. The
handoff binds the task to the exact implementation run. An idle or merged SDK host cannot finish
the task, and a host disappearing after the exact run appears only removes the stale session
pointer. The task reaches done only when that exact provider projection becomes processed, at
which point its pull request becomes the outcome link. A later provider worker joins the same
commission through its exact run link and remains driven by the provider.
The Terminal home stays recorded until standard cleanup releases it. A Terminal task saved by an
older build with no precomputed run identity can still bind once when a child in that home appears
inside a projected provider worktree. A discovered child can confirm a matching prebound identity,
but cannot replace it with a different run.

Source: \`docs/dispatch-and-backlog.md#task-kinds\`

### Task kinds

The **Kind** picker in Dispatch chooses what the task delivers. **ship** is the default. The
other kinds change what the agent is told and what counts as finished.

**bugfix** performs a deep root-cause investigation and reproduces a reported issue where
practical before framing options, then produces a reviewable diff. Before proposing approaches
through \`request_input\`, it evaluates whether the bug belongs to an unnecessary edge case,
behavior, or feature that could be removed, simplified, or avoided (including that path with
tradeoffs when warranted alongside targeted fixes), and pauses for the operator's chosen path
before implementing and verifying the change; see
[Task completion contract](docs/agent-guides/architecture.md#task-completion-contract) for the full
sequence and multi-turn handoff boundary. Its default
[Bug Fix Review](docs/workflows.md#built-in-workflows) workflow checks root cause, regression proof,
and code risk before the pull request; explicit workflows and None still win.

**document** writes or maintains repository documentation and produces a reviewable diff.
It is available in Dispatch, backlog, Recurring Missions, and task sources, with per-kind
harness/model defaults in [Settings > Models](docs/models.md#task-kinds). Its default
[Documentation Review](docs/workflows.md#documentation-review) checks the documentation before the
ordinary PR handoff; explicit workflows and None still win. Ship remains the global kind default.

The initial turn completes the documentation, focused verification, and applicable evidence
registration, then hands off to Mission Control before commit, push, PR, or CI work. It shares
Ship's PR follow-through and recovery. Documentation is its intended deliverable, so a docs-only
diff is not suppressed as an incidental review artifact.

**chat** starts a conversation rather than a delivery. The task box becomes **What would you
like to talk about?**, and that opener is required and delivered exactly as written. A chat
launches immediately from the manual single-agent Dispatch form. It cannot be added to the
backlog, carry dependencies, be created by a task source, or be selected for an Ensemble
member. The one exception is a [Recurring Mission](docs/recurring-missions.md#chat-missions): a
mission may name **chat**, and each run files a chat into the backlog that Foreman launches in a
fresh session like any other run. Mission Control adds no task-kind prompt appendix, artifact, or archive
contract. Chat agents can still schedule separate work with Mission MCP's \`create_task\` and
launch it with \`dispatch_task\`; both tools are pre-approved on chat launches. These tasks use
the ordinary backlog and dispatch checks while the original conversation stays a chat.

With **After work** left at **None**, chat completion stays human-ended. Foreman can recognize
that the agent has answered, but it does not offer or send an automatic completion action; the
session stays live for later turns until you choose **Complete**. If you explicitly select a
Workflow, that Workflow follows the same completion boundary and safeguards as other work.

**resident** is not a choice in the Kind picker. A resident task is launched only from a
[resident profile](docs/residents.md), through **Dispatch > Resident**, and every other creation path -
Single agent Dispatch, MCP \`create_task\`, a Recurring Mission, a task source, the backlog editors -
refuses it. It always runs in the Agent SDK with its profile's harness, model and effort, receives
its Persona and instructions as standing instructions, and, like chat, ends only when you choose
**Complete & close**.

**scout** also changes what "finished" means for that task: a scout is asked, in its own
prompt, to write self-contained static reports at \`docs/reports/<slug>/report.html\`, one
directory per report, and submit them. Normal completion requires at least one complete report
and verifies every explicit submission as a durable [scout archive](docs/archives.md). If the report is unavailable, the operator
must separately confirm **Close without report** after seeing the archive warning. Its worktree
is not reclaimed by completion, so the answer remains available for explicit cleanup. No pull
request is expected, and the conversation is not archived.

**plan** changes what the agent is told, the way scout does, and in the opposite direction. A
plan task's intent arrives exactly as you wrote it, followed by a contract that hands the work
to the [HTML Plans skill](docs/skills-and-settings.md). In repository mode, save Markdown at
\`docs/plans/<name>/plan.md\` and generate \`plan.html\` for review; HTML enters the checkout only
when the plan's pinned policy opts into HTML publication. In local mode, save the complete
Markdown and HTML bundle in Mission Control's repository-scoped local plan store, with no
checkout files. See [managed plans](docs/managed-plans.md#tools-and-storage) for the local path
and managed tools.

In either mode, ask for the review - and for every open choice in it - through
\`request_plan_decisions\` rather than in prose, and end the root plan's first review with the phased
implementation follow-up. Choose it and the phases are added to the same bundle and scheduled
as dependency-linked backlog tasks gated by the saved plan's publication policy.
The follow-up is required even when the plan has no other open choices, with an option to stop
after the plan. Only selecting phasing authorizes the Phased Plan skill to break up and schedule
the plan; declining or dismissing does not. Later repair and re-approval reviews retain the
submitted choice without repeating the offer. Derived phases do not repeat it either.
Plan completion checks include this requirement in both storage modes.

The contract **points at** that skill rather than restating it, which is the one place plan
differs from scout in kind and not just in wording. A scout's contract repeats its skill,
because a scout's report is enforced by the archive and had to hold with every skill switched
off. A plan's does not, so **HTML Plans and Phased Plan both have to be switched on** before a
plan can be dispatched. With either one off the dispatch is refused on the form, naming the
toggle and where to find it, rather than launching an agent that would improvise a plan nobody
asked for. Backlogging a plan task is always allowed - the check is asked again at the moment
it launches.

With [Grill me first](docs/dispatch-and-backlog.md#grill-me-first) on, a plan task interviews you before it drafts. The
plan contract above follows the interview unchanged, review and phased follow-up included.

A repository plan with a bound workflow finishes its approved artifacts and requested scheduling, then
ends its planning turn before creating a PR. Foreman judges that planning boundary and starts
the automatic workflow; its PR action owns publication. With no workflow bound, Phased Plan
creates the PR directly. The skill refreshes ownership with \`get_plan_publication_context\`;
manual bindings keep their manual submission boundary, and an unavailable read does not permit
direct publication. Artifacts still must be committed and pushed before phase tasks are
scheduled. Those tasks depend on the planning session and remain blocked until the planning
PR merges, when their referenced paths become available on the default branch.

The plan also **outlives the checkout it was written in**. When anything is about to destroy
that checkout - Reclaim, Remove, Cancel, Reschedule, or the startup pass after a restart the
agent did not survive - the plan directories this task wrote are captured into the
[archive library](docs/archives.md) first, as ordinary files on your machine that stay readable
after the worktree, the task card, and even the database are gone. Which directories those are
comes from the task's own diff, so an unrelated plan sitting in the same checkout is never
swept up. Unlike a scout, nothing about a plan **waits** on that: the task reaches done on its
own boundary, and a plan task that wrote no plan releases its worktree.

**pipeline** hands the whole run to the enabled external engine. It preselects **None** for
After work because Mission Control has no task worktree or agent completion boundary to hand
to a Workflow. In the guided pass, choosing it completes the pass immediately because the
Harness and After work questions do not apply. A pipeline launch owns one repository, so
choosing it also clears repositories attached while another kind was selected. Its eventual
pull request is still adopted by
[GitHub Inspector](docs/inspector-and-shipping.md#only-our-pull-requests) from the pipeline
projection and appears in Shipped.
The same projected run is also the task's completion boundary: the first child agent proves
the durable task-to-run join for a task created by an older build. New dispatches persist the
provider, repository, and canonical idea slug before their configured Engineer host starts. A
processed exact projection settles either runtime without treating the SDK host or a downstream
child as the completion owner. Opening a pull request concludes the provider run but does not by
itself satisfy declared task dependencies, which retain their merge-only rule.

Once the task has a session, this selection is frozen so the task row and
the already-armed Workflow cannot disagree. MCP-created tasks, task-source sweeps, and
Recurring Missions resolve the same per-kind dispatch default when they create an ordinary
task of a kind those surfaces support without naming a Workflow.
Internal Ensemble member and replacement tasks opt out because an Ensemble's optional
Workflow belongs only at its final N-to-one handoff.

## Workflows, review and shipping

Source: \`docs/inspector-and-shipping.md#github-inspector-automated-pr-review\`

### GitHub Inspector (automated PR review)

GitHub Inspector is the remote reviewer. It is separate from the local Personas
in [No-Mistakes Review](docs/workflows.md#built-in-personas). No-Mistakes versions 9 through 17
completed after verified PR publication; versions 18 and 19 include the final Inspector gate.
A published workflow keeps its own completion policy. Installing that gate does not enable
Inspector globally or grant posting permission.

Saving Inspector settings refreshes session summaries and wakes active workflow gates
against the adopted PR ledger. Each gate keeps its pinned workflow version. A settings
change supplies no fresh GitHub observation to a gate waiting for a push or a repair grant.

The GitHub Inspector reviews the pull requests **Mission Control opened** - and only those -
against the reviewed repo's [\`INSPECTOR.md\`](docs/inspector-and-shipping.md#inspectormd), leaves inline review comments for what it finds,
answers replies in its own threads, re-reviews on every push, and resolves its own
threads once a push fixes what they were about. When a live review finds nothing further
and every earlier GitHub Inspector finding is resolved, it leaves one top-level comment for that
head saying the pull request is safe to merge.

Source: \`docs/inspector-and-shipping.md#shipping-yolo-mode\`

### Shipping (YOLO mode)

**Settings → Shipping** is where you decide what lands without you. **YOLO mode** merges
the pull requests Mission Control opened - the same adopted set the GitHub Inspector reviews, and
only those.

It ships **off**, trusting **no repositories**, with a **10 minute** soak.

Source: \`docs/inspector-and-shipping.md#it-needs-the-github-inspector-fully-on\`

### It needs the GitHub Inspector, fully on

YOLO mode rides the GitHub Inspector's poll and merges what the GitHub Inspector reviewed clean, so with
the GitHub Inspector switched **off** nothing is ever reviewed, nothing qualifies, and nothing
merges. It is not a way to merge unreviewed pull requests.

All **three** of the GitHub Inspector's switches count, not just the first, because a review it
never published is not a review anything may act on:

|GitHub Inspector state|YOLO mode|
|---|---|
|**off**|nothing is reviewed, so nothing merges|
|on, but **dry run**|it reviews and publishes nothing - no merge|
|on and live, repo **not on the GitHub Inspector's allowlist**|same: it reviews, publishes nothing - no merge|
|on, live, repo on **both** allowlists|the gates above decide|
|on, live, **Local review** on, repo on both allowlists|a head recorded \`local\` stands in for the published review - see below|

The middle two are worth stating plainly because they are not obvious: dry run still
*reviews*, and it advances the reviewed head exactly as a live round does. Only the
publishing stops. So "the GitHub Inspector reviewed this push" is true in dry run, and it is not
sufficient - **dry run means dry for the merge too**. While YOLO mode is armed, Shipping's
**Prerequisites** card names whichever of the three is in the way and links to the control
that fixes it, and with Local review on its Dry run line says locally reviewed pull requests wait
too; each reason also appears per pull request in the *Merge queue*. The session detail
says so only while something is genuinely unmet - a checklist of green ticks is one nobody
reads on the day a tick turns red.

Switching from dry run to live does not promote the review that already ran. The reviewed
head records the GitHub Inspector posture that produced it; once live, the GitHub Inspector reviews that
same head again, and only the new live result can authorize a later merge. Rows created by
an older build have no recorded posture and fail closed through the same re-review path.

**A matching Local Inspector review is the one other review a merge may rest on.** With
[Local review](docs/inspector-and-shipping.md#local-inspector-preview) on, the worker records a head whose Git tree and base a
passed Local Inspector attempt read as \`local\`, and records it only while the GitHub Inspector is
Live. The merge predicate accepts that record only while all of these hold, read on every sweep:

- the GitHub Inspector's current posture is **live**. This is the first gate above and it is
  unchanged, so while the GitHub Inspector is off, in **Dry run**, or the repository is not on
  its list, nothing merges, a matching local pass included;
- Local review is still on;
- the recorded head is the observed head, against the same base;
- the workflow manager still reports the match for that exact head.

The block reason says which condition failed. With the GitHub Inspector off, in Dry run, or the
repository off its list, the first gate refuses as \`inspector-off\`, \`inspector-dry-run\` or
\`inspector-not-allowlisted\`. A recorded head that is not this push, or was recorded against
another base, is \`not-reviewed\`. \`local-review-missing\` applies only to a head recorded \`local\` on
this push and base whose backing is gone - Local review switched off, or the manager no longer
reporting the match - and holds it until the worker's GitHub review of the head replaces the local
record. A push that changes the tree no longer matches, so it needs a GitHub review like any other
head. A later commit with the same tree and base still matches: the worker
records it as \`local\` on its next sweep, and until then the predicate holds it as \`not-reviewed\`
because the recorded head is another commit. CI, the soak, threads, requested changes, the
default-branch rule, the stack release and the merge grant all still apply.

The two allowlists stay separate: letting the GitHub Inspector comment on a repo is a smaller
grant than letting it merge there, so a repo has to be on both. Shipping's list does not
stand in for the GitHub Inspector's. Both are columns of
**Settings → [Trust](docs/skills-and-settings.md#trust-who-may-act-in-which-repository)** now (the Shipping panel shows
the merge count and links there); the separation is exactly why Trust draws them as two
columns and flags the one dangerous combination - merge granted, review not - in amber.

## Workflows and runs

Source: \`docs/workflows.md#workflow-drafts-and-published-versions\`

### Workflow drafts and published versions

A session can read drafts and published versions, and validate a candidate draft, through
[workflow authoring through MCP](docs/workflows.md#workflow-authoring-through-mcp).

A workflow is a chain of **stages**, and the **Pipeline** view is where you author one. It
draws Session, the stages between it, and the End outcome. You add, remove and reorder stages,
and Pipeline generates the connections. On the ordinary repair path, a failure returns the submission
to Session. [Per-judge repair limits](docs/workflows.md#per-judge-repair-limits) govern what happens when a
judge reaches its allowance. The last stage's pass reaches End.

There are two kinds of stage, and the difference is what they do to the run:

<a id="evaluation-stage-advancement"></a>

- An **evaluation** stage holds one or more Persona reviewers and deterministic Checks. They
  all read the same submission. A stage with two or more members uses an all-pass Join that
  waits for a passing result from each member. A judge skipped under
  [per-judge repair limits](docs/workflows.md#per-judge-repair-limits) supplies its own passing result.
  The Join still waits for passing results from the other members.
- A **[session action](docs/workflows.md#session-actions)** stage holds exactly one action and no members. It
  does not judge the work - it *sends* an instruction to the bound session, waits for that
  turn to finish, and captures fresh evidence. Its outgoing seam says \`complete\`, never
  \`pass\`, and everything after it reviews the new evidence rather than the evidence the
  stages above it saw.

A brand-new workflow opens on Session, one empty stage affordance, and End - opening it never
edits it. Picking a Persona from the stage's inline list makes it stage 1; picking a second
makes the two run **in parallel on the same submission**. See
[how an evaluation stage advances](docs/workflows.md#evaluation-stage-advancement). A version
published with that shape runs correctly on any build, but an older build refuses to
re-publish it.

Reorder by dragging a member onto another slot or another stage, or from the keyboard:
arrow keys move between cards, <kbd>⌥</kbd> plus <kbd>←</kbd> / <kbd>→</kbd> moves the focused
stage along the chain, <kbd>⌥</kbd> plus <kbd>↑</kbd> / <kbd>↓</kbd> moves the focused member
within its stage, and <kbd>Delete</kbd> removes the focused card after a confirmation.
Announcements and labels name members and stages; no surface prints a node id. A stage's name
is derived, not stored: one member names its own stage, and a parallel stage reads "Stage N".

A chain longer than the pane **scrolls sideways** and shows a horizontal scrollbar, so stages
past the right edge can be scrolled to. A pipeline that fits shows no bar.

**Graph** is the other half of the toolbar toggle, and it still edits anything. Add Persona,
**All-pass Join**, **Check**, **Session action** and End nodes from the left palette, then
connect the directional handles: Session emits \`submitted\`; a Persona, Check or Join emits
\`pass\` and \`fail\`; a session action emits only \`complete\`; failures may return to Session for
changes. Session needs at least one \`submitted\` route and may fan out to several. A Join needs
both outcomes from at least two distinct predecessors, waits for one result from each, and
passes only when every result is \`pass\`. A predecessor may be a Persona, a Check or another Join, and
never a session action - an action produces no verdict for a join to aggregate. Cycles are
legal only when they include Session. Persona-only cycles are rejected because they could
spend repeatedly against unchanged work. There is no checkpoint node and GitHub Inspector is not a
graph node.

The Pipeline view is offered exactly when a draft *is* a pipeline: one Session, a linear chain
of stages, one End, and nothing else. A graph drawn freehand that is not - two End nodes, a
fail routed somewhere other than Session, a Join fed from two different stages - opens in
Graph with a banner naming each reason in a sentence. Both views write ordinary draft graphs,
so a draft moves between them freely and existing workflows need no migration.

There are two add controls, because they answer two different questions. **＋ Stage**, on the
seam between cards, creates a stage and offers all three things a stage can be: your Personas,
the check slots, and your addable session actions, grouped. The picker inside an
evaluation stage adds another *member* to it, so it offers Personas and checks only. A session
action stage has neither - it holds exactly one action by construction - so its own control
chooses **which** action it sends. Checks are offered even before you have authored a Persona,
because the slots are a fixed vocabulary rather than something you configure here.

Immediately after End, the Pipeline draws a fixed **GitHub Inspector** footer whenever the workflow's
final gate is GitHub Inspector. It is a projection of the completion policy and not a stage: it has
no drag handle, no member list, no graph edge and no delete, it is marked \`Fixed\`, and its
switches are the ones in the settings rail. End is still where the graph succeeds; GitHub Inspector
claims that success afterwards. A workflow whose final gate is None shows no footer at all.

Source: \`docs/workflows.md#built-in-workflows\`

### Built-in workflows

These ready-made workflows ship already published in the Library:

|Workflow|Judges, in stage order|Finishes with|
|---|---|---|
|**General Review**|Intent Conformance; then Code Risk, Code Quality, and Test Coverage; then Test Evidence and Slop Filter|Verified Pull Request action|
|**Bug Fix Review**|Intent Conformance; then Root Cause & Regression, Code Risk, and Test Coverage; then Test Evidence and Slop Filter|Verified Pull Request action|
|**No-Mistakes Review (High Rigor)**|Intent Conformance and Test Coverage; then Code Risk, Code Quality, and Code Design; then Test Evidence, Documentation, and Slop Filter|Verified Pull Request action, then GitHub Inspector|
|**Plan Validation**|Intent Conformance; then Plan Consistency, Phase Dependencies, and Plan Feasibility|Verified Pull Request action|
|**Local Plan Validation**|The same plan review roles over an exact local revision|Local plan publication|
|**Documentation Review**|Intent Conformance; then Documentation Steward, Documentation Consistency, and Conciseness & Reference|Verified Pull Request action|

General suits ordinary changes. Bug Fix trades general quality review for causal and regression
proof. High Rigor adds design and documentation review plus remote Inspector follow-through for
complex work. The three implementation workflows begin with configured typecheck, test, and lint
Commands in parallel.
Unconfigured slots skip and pass. All presets use Foreman complete, live repair delivery, and
automatic resumption, subject to the existing trust and execution settings. See
[Built-in repair settings](docs/workflows.md#built-in-repair-settings) for the default limits and overrides.
[Workflows V2](docs/workflows-v2.md#built-in-workflows) has the same six workflows.
The current versions pin no provider or model: each judge uses its Persona's routing, then
the app-wide provider and model defaults. Earlier published versions retain their pinned Codex
routing for existing bindings.

Plan Validation v2 follows its judges with the verified Pull Request action. It has no code-test
Commands, Slop Filter, or Inspector gate. Existing v1 bindings retain their review-only graph;
upgrade or rebind them explicitly to add publication. Custom workflows retain their own authored
completion behavior. Plan Validation compares
complete relevant plan files, not just changed hunks: repeated requirements and interfaces, phase
producers and consumers, safe intermediate states, and feasible validation steps. Single-phase
plans receive the same checks across their sections and tasks. Missing or truncated comparison
material is reported as a gap. Plan tasks with Persona review receive instructions to register a
frozen text artifact containing the root plan, phase files, relevant unchanged references, and
recorded decisions. Its evidence preflight is advisory; plan judges own document completeness.

## Settings

Each category is a page at \`#/settings/<id>\`, with its id in brackets below. Search the individual settings with \`mission_settings\` (\`find\`) rather than guessing a key.

**This screen**

- **Dispatch** (\`dispatch\`): How the dispatch form asks for a task.
- **Display** (\`display\`): How the dashboard arranges sessions, and how transcripts are drawn.
- **Keyboard** (\`keyboard\`): Rebind any shortcut.

**Sessions**

- **Achievements** (\`achievements\`): Goals to reach by using Mission Control, and your level. Shown only with the \`achievements\` flag on.
- **Cost** (\`cost\`): Usage telemetry and what the topbar reports.
- **Feature flags** (\`feature-flags\`): Choose preview features and manage features that are on by default.
- **Harnesses** (\`harnesses\`): Defaults each agent is dispatched with.
- **Inbox** (\`inbox\`): Which kinds of row reach the inbox, volume controls, and written detail.
- **Plugins** (\`plugins\`): Plugins you added, and which exact copies you approved. Shown only with the \`plugins\` flag on.
- **Reports** (\`reports\`): When agents post reports, and whose reports are muted.
- **Restore** (\`restore\`): Preview and restore automatic settings snapshots.
- **Setup** (\`setup\`): Application updates, external tools, and what is still missing.
- **Skills** (\`skills\`): Which skills every session gets.
- **Standing instructions** (\`standing-instructions\`): Text every session gets, per repository.
- **Storage** (\`storage\`): Disk use, backup limits, the idle-cache budget, cleanup and low-space warnings.
- **Task shaping** (\`task-shaping\`): Shapers that gather context and choose guidance for a task. Shown only with the \`task-shaping\` flag on.
- **Tasks** (\`tasks\`): What each kind of task is dispatched with.
- **Telemetry** (\`telemetry\`): What this app records about itself, and where any of it is sent.
- **Voice** (\`voice\`): Talking to agents by name: whether voice is listening, and how it behaves. Shown only with the \`voice\` flag on.
- **Worktrees** (\`worktrees\`): Repositories, limits and cleanup.

**Background work**

- **Foreman** (\`foreman\`): The auto-responder's posture and trusted repos.
- **Models** (\`models\`): Models for the app's own calls, and per task kind for dispatched work.
- **Task sources** (\`task-sources\`): Upstreams that pull work into the backlog.
- **Workflows** (\`workflows\`): Live repair delivery, workflow Commands, and how long run history is kept.

**Leaves the machine**

- **GitHub Inspector** (\`inspector\`): Remote review of the pull requests we open.
- **Shipping** (\`shipping\`): Whether clean pull requests merge themselves.
- **Trust** (\`trust\`): Which repositories each subsystem may act in.

## Feature flags

Set flags in Settings > Feature flags (\`#/settings/feature-flags\`). Changes apply in all windows immediately. Stage \`on\` is on by default, previews are off. **Enable all** enables previews. Opt-in previews require their own switch.

|Flag|Label|Stage|What it does|
|---|---|---|---|
|\`achievements\`|Achievements|on|Earn achievements and Mission Control levels for using the app, counted on this machine from what you have already done.|
|\`automatic-worktree-cleanup\`|Automatic worktree cleanup|on|Clean up finished checkouts, idle leases, check residue and leftovers in the background, holding them for a few days.|
|\`backlog-delete-close-source\`|Close source item when deleting backlog tasks|on|When deleting a backlog task imported from a task source such as GitHub Issues or Jira, offer an optional choice to close or resolve the upstream item with an optional reason.|
|\`bug-fix-inspector\`|Bug Fix Inspector|preview|Offer an optional resident that investigates Mission Control bugs and prepares GitHub issues for approval.|
|\`code-block-copy\`|Copy button on code blocks|on|Add a Copy button to fenced code blocks in conversations, plans and reports. Files preview is unchanged.|
|\`copilot\`|Copilot|on|Mission Control's built-in guide: ask how to do something and get an answer that cites the docs.|
|\`cost-dashboard\`|Cost dashboard|preview|Open Settings > Cost on what a merged pull request costs, with filters and breakdowns. Off, cost is still recorded.|
|\`display-settings-hub\`|Display settings hub|on|Organize Settings > Display into a six-card overview hub with focused sub-panels and a sibling switcher.|
|\`editable-intent\`|Editable intent|on|Read and edit the intent a session is judged against from its Intent tab, with a History of every change. A task's next conversation starts from its last intent, and changes nobody clicked are listed in Foreman settings.|
|\`ensemble-live-review\`|Live review for ensemble winners|on|Start a Live workflow on the winning session after you confirm the winner in Ensemble.|
|\`enterprise-packages\`|Enterprise package recommendations|preview|Show your organization’s recommended packages and installation guides under each coding agent in Setup.|
|\`factory-droid-preview\`|Factory Droid preview|opt-in preview|Show local CLI and API key readiness in Settings > Setup. Does not enable dispatch.|
|\`focused-inbox\`|Focused Inbox|on|Inbox volume and written detail in one place, with previews of Replies and Reports and matching Report guidance.|
|\`foreman-workflow-auto-submit\`|Unstarted workflow notices|preview|When a session's Foreman Complete workflow has not started after its work finished, show a Stuck row in the inbox and the same state on the bind chip, naming the workflow and the cause, with Submit now (or Accept intent and start workflow) to start it in one click.|
|\`gemini-integration\`|Gemini via Antigravity CLI|on|Enable Gemini sessions, run on Google's Antigravity CLI (agy), across Setup, Harnesses, Dispatch, and backlog pickers.|
|\`github-kind-mapping-editor\`|GitHub task kind mapping editor|on|Show the Advanced editor for GitHub issue label rules in Task sources. Each source keeps using its saved mapping when the editor is hidden.|
|\`guidance-matching\`|Guidance matching|preview|Review in setup which shared guidance a repository matches, applied at launch with a three-day cache.|
|\`headless-mode\`|Headless mode|preview|Dispatch from a terminal and optionally install the background service. Turning this off removes both login jobs.|
|\`herdr-desktop\`|Herdr Desktop|opt-in preview|Use Herdr Desktop as a terminal backend: discover its panes, dispatch into a space you choose, and focus them.|
|\`inbox-direct-answers\`|Direct decision answers|on|Always permit a direct multiline free-form answer on every request_input and plan decision, with stacked actions on free-text questions.|
|\`inbox-file-previews\`|Inbox file previews|on|Open linked checkout files over the inbox so you can return to your unfinished answer.|
|\`inbox-launch-failures\`|Did not start in the inbox|on|List each dispatch that did not start in the attention inbox, with its reason, how many attempts failed, and what Mission Control will do next.|
|\`inbox-scout-reports\`|Scout reports in Inbox|on|Let sessions send archived scouts to Reports. Read scout evidence and attached documents inline or expand them for more space.|
|\`inbox-settings-hub\`|Inbox settings hub|on|Split Settings > Inbox into overview cards and pages.|
|\`inbox-title-bar\`|Inbox in the title bar|on|Choose which kinds of row reach the inbox, remind yourself about a stuck session later, and dismiss stuck rules and reports for good.|
|\`inspector-review-recovery\`|Inspector review recovery|on|Allow the operator to grant a bounded number of additional reviews to one exhausted pull request.|
|\`leftover-checkouts\`|Leftover checkouts|on|Review and remove unowned worktree folders, orphans and dead Git registrations.|
|\`local-inspector-opt-in\`|Local Inspector|opt-in preview|Review the submitted checkout in a workflow before opening a pull request.|
|\`local-inspector-recovery\`|Automatic Local Inspector recovery|opt-in preview|Review large changes in timed steps and retry missing evidence automatically. Requires Local Inspector. Extra provider calls may increase cost.|
|\`managed-session-completion\`|Managed session completion|on|Keep managed conversations recoverable until you explicitly complete them.|
|\`one-press-shortcuts\`|One-press shortcuts|preview|One key per screen; needs Headless, mctl setup.|
|\`outcome-ledger\`|Outcome ledger|preview|Record a learning outcome for every finished task, for headless mode and other harnesses to read.|
|\`persona-repository-access\`|Persona repository access|on|Give selected workflow reviewers read-only access to the submitted checkout.|
|\`plugins\`|Plugins|opt-in preview|Add plugin folders in Settings > Plugins and approve each exact copy.|
|\`pull-request-writing\`|Pull request writing instructions|on|Use personal pull request writing instructions and preserve the draft reviewed by a workflow.|
|\`relayed-goal-amendments\`|Relayed Goal amendments|on|Confirm a change to an implementation session's Goal from the attention inbox.|
|\`remote-control\`|Remote Control|preview|Turn Remote Control on for a running Claude Agent SDK session, so you can open and steer it from claude.ai/code and the Claude phone app. Each switch-on asks you to confirm. Claude terminal sessions get a Send /remote-control button.|
|\`reply-briefs\`|Reply briefs|on|Long Replies open on their agent's brief. Needs Focused Inbox.|
|\`repo-setup\`|Agent setup prompts|preview|Turn on agent setup prompts: a check for each repository's AGENTS.md and memory index, offered in the new-task form and above the Claude Code prompt, with Start (which files the setup task), Not now and Never.|
|\`report-briefs\`|Report briefs|on|Reports open on a brief their agent writes; Replies show as written. Needs Focused Inbox.|
|\`repository-clone\`|Clone repositories from GitHub|on|Clone a GitHub repository by owner/name through your gh into your clone folder, index it, and trust it only when you choose, as a visible job you can cancel or retry.|
|\`resident-card-names\`|Resident names on cards|on|Offer a Display setting that shows a resident's profile name on its board card beside the call sign it answers to.|
|\`resident-loop-settings\`|Resident loop settings|on|Expose resident active hours and wake cadence to session settings. Apply saved schedule edits to live residents.|
|\`resident-model-fallback\`|Resident model fallback|on|Let a resident profile name a second harness and model to run on when Claude Code is missing, signed out or out of usage, and return to its primary at a later wake.|
|\`resident-standing-instructions\`|Resident standing instructions|on|Write shared launch instructions for residents in Settings > Standing instructions.|
|\`scout-reader-layout\`|Scout reader layout|preview|Size a scout's prompt or open a full reader.|
|\`session-scoped-skills\`|Session-scoped skills|on|Give each Claude, Codex, Pi and Gemini session Mission Control starts or resumes its enabled skills from a private folder of its own. Mission Control stops installing them for every session on this machine unless Settings > Skills keeps them installed.|
|\`sessionless-failed-task-history\`|Failed task history in Sitrep|preview|Find and delete failed tasks without a session from Recent outcomes.|
|\`setup-tours\`|Guided tours in Setup|on|Move Help & tours from the Settings sidebar to an illustrated Guided tours tab in Setup.|
|\`shaper-sign-in\`|Shaper sign-in|preview|Sign a remote shaper in to an OAuth-protected server from Settings > Task shaping.|
|\`storage-ledger\`|Storage usage ledger|on|Restore the last known storage usage and full-check schedule after restarting.|
|\`system-notifications\`|System alerts|preview|Daemon errors, including failed database backups.|
|\`task-shaping\`|Task shaping|preview|Call registered shapers at dispatch and add the context they return to a worker's first prompt. Register and dry-run them in Settings > Task shaping.|
|\`task-source-sync-review\`|Task source sync review|on|Resolve reviews in bulk.|
|\`top-bar-workflows\`|Workflows in the top bar|preview|Show how many workflow runs have a reviewer or a Command running, beside the working count.|
|\`trusted-folders\`|Trusted folders|on|Trust a whole folder such as ~/code: every repository inside it, at any depth, gets Foreman, Workflows and GitHub Inspector. Never YOLO merges.|
|\`voice\`|Voice addressing|on|Talk to agents by name, with speech recognized on this machine. Explicitly switching Voice on also allows a decision provider or signed-in Codex to receive unclear sentences as text with candidate names or card choices.|
|\`voice-answer-length\`|Spoken answer length|on|Choose how long a spoken answer may be: Brief, Detailed (up to five sentences) or Extended (about eight to ten). Say "in detail" to hear a longer answer to one message. Pressing the talk key stops it. Requires Spoken inbox announcements.|
|\`voice-card-fill\`|Voice card fill without a name|on|With a question or plan card focused in the inbox, say your answer without a call sign: "first one A, second one B", "option two", "pick B" or "Postgres" fills that card, and "submit" sends a focused plan. Starting with a call sign still sends a message to that agent.|
|\`voice-conversation\`|Push-to-talk conversations|preview|Say “talk to Sidekick” or “Sidekick, let’s talk” using the agent’s call sign, or use Conversation on a session. On release, ordinary speech goes straight to the connected session, even with a text field focused. Requires Push-to-talk, Voice addressing, Spoken inbox announcements and playback. Answer questions in the inbox.|
|\`voice-custom-words\`|Voice custom words|on|In Settings > Voice > Names & routing, list words voice mishears and what it wrote instead, for dictation, messages and the live preview. Exact whole words only; stays on this machine.|
|\`voice-first-preview-hold\`|Voice first-preview hold|on|In Always-on listening, wait until a phrase holds 300 ms of voiced audio before showing its first live words, so room noise and typing stop flashing words like "Okay" or "Mm-hmm". What is sent, and to whom, is unchanged. Applies to the macOS listener.|
|\`voice-form-fill\`|Voice form fill|opt-in preview|Requires Voice addressing. Say “Dispatch”, “Inbox” or “Settings” outside an editor. You can also open visible pages by voice. On pauses, model providers can receive your speech, task description, labels, kind, repository choices, selected model and effort, selected questions, options, draft answers and visible setting names. Navigation never sends setting values or submits a form. Voice recognizes the opening keyword and complete standalone send commands locally. If you pause before finishing a send command, a provider may receive the partial speech. Inferred sends show a two-second countdown you can stop.|
|\`voice-inbox-replies\`|Voice replies in the inbox|on|File a voice request's written reply in the inbox when it was not fully spoken. Play it, mark it read, mute its agent, answer it or start a follow-up task. Its text is deleted after the retention you choose. Requires Spoken inbox announcements.|
|\`voice-local-holds\`|Direct push-to-talk|on|Open and close the macOS microphone directly from the desktop shortcut while Push-to-talk is armed.|
|\`voice-prefix-recovery\`|Voice prefix recovery|on|Look for the call sign in the first five words, not only the first: "Yeah. Sidekick, check the build." goes to Sidekick and the stray "Yeah." is dropped. A name that only sounds close asks who it is for. A push-to-talk hold with no name asks you to pick a recipient instead of dropping your words. Speech that names an agent in its first five words can be sent to it; the cancel countdown still applies.|
|\`voice-speaker-overlay\`|Speaker overlay|on|Show who is speaking in the top right of the dashboard. Turn on live captions in Voice settings to see the spoken words. Requires Spoken inbox announcements.|
|\`voice-spoken-replies\`|Spoken inbox announcements|on|Hear direct answers and inbox announcements in each session or resident's own voice. Requires Voice addressing and Speak replies aloud.|
|\`voice-surface-placement\`|Independent voice surface placement|opt-in preview|Choose separate screen positions for send countdowns, errors and small notices, and the recipient picker in Settings > Voice > On screen.|
|\`voice-wake-word\`|Voice wake word|preview|Let Always-on ignore speech until you say "Houston" or your own word. Turn it on in Voice settings.|
|\`work-streams\`|Work streams|on|Group tasks and sessions across repositories into named streams, filter the fleet, and archive finished work. Switching this off keeps saved memberships and returns to an undivided fleet.|
|\`workflow-check-controls\`|Workflow check controls|preview|Set binding defaults, inspect the check queue and let controllers disable or prioritize pending Commands.|
|\`workflow-decision-recording\`|Workflow decision recording|on|Record a decision directly on a live workflow run from the desktop app.|
|\`workflow-history-retention\`|Workflow history retention|on|Expire finished history by age and automatically cancel stale blocked runs.|
|\`workflow-inbox-cards\`|Workflow attention|preview|Count live workflow blocks, failures and overdue waits under Needs you on the Line.|
|\`workflow-inbox-stage-ledger\`|Workflow Inbox stage ledger|preview|Stage progress, redacted errors and scoped reruns. Needs Workflow attention.|
|\`workflow-infrastructure-auto-retry\`|Workflow infrastructure auto-retry|preview|Retry Persona timeouts and connection failures after a cool-off.|
|\`workflow-mcp-authoring\`|Workflow authoring through MCP|on|Let sessions read and write the workflow library through the workflow_library MCP tool: workflows, published versions, Personas, Session Actions and Commands, dry-run validation, and direct edits to workflow drafts, Personas nothing uses and custom Session Actions, each audited on the session. The workflow builder also shows non-blocking warnings and a read-only Repair resumption setting.|
|\`workflow-persona-model-fallback\`|Workflow Persona model fallback|on|Continue a Persona review on Codex when Claude reaches its account usage limit.|
|\`workflow-session-recovery\`|Workflow recovery from sessions|on|When a workflow run owned by a Claude session stops and offers recovery moves, tell that session and let it ask you to pick one with the same labels the dashboard shows.|
|\`workflows-v2\`|Workflows V2|opt-in preview|Create and bind workflows that run on the new, simpler engine.|
|\`worktree-cleanup-recovery\`|Worktree cleanup recovery|preview|Delete finished worktrees or save their files from Inbox, dismiss cases, and reopen them in Worktrees.|
|\`worktree-evidence-cleanup\`|Worktree evidence cleanup|preview|Clean up removed worktrees' ignored files.|
|\`worktrees-split-view\`|Simpler Worktrees settings|on|Tabs, search and plain-language actions in Settings > Worktrees.|

## How do I: recipes

### How do I open the Attention Inbox and answer a question?

1. Click the **Inbox mark** at the end of the title bar, or press \`i\`.
2. With **Inbox in the title bar** switched off, click the **to answer** count in the top bar, or press \`e\` on the Board, instead.
3. Answer under **Questions from agents**.

Source: docs/attention-and-alerts.md#attention-inbox-one-place-to-drain-what-needs-you

### How do I get my agents' pull requests reviewed and merged automatically?

1. Turn GitHub Inspector fully on, so it reviews the pull requests Mission Control opened.
2. Open **Settings > Shipping** and turn on **YOLO mode**.
3. Add the repositories you trust. None are trusted at first, and a merge waits out a 10-minute soak.

YOLO mode ships off. With Inspector off nothing is reviewed, so nothing merges.

Source: docs/inspector-and-shipping.md#shipping-yolo-mode, docs/inspector-and-shipping.md#it-needs-the-github-inspector-fully-on

### How do I just talk with an agent instead of shipping a change?

1. Open Dispatch and set **Kind** to **chat**.
2. Type what you want to talk about in **What would you like to talk about?**
3. Dispatch it. It launches at once.
4. When you are done, choose **Complete**.

A chat stays open until you complete it.

Source: docs/dispatch-and-backlog.md#task-kinds

### How do I clear a report from my "to read" count?

1. Open the report in the inbox. Unread reports are on the **To read** tab and in the Inbox mark's neutral badge (the **to read** count when **Inbox in the title bar** is switched off).
2. Press **Mark read**, reply to it, or start a follow-up from it.

Only opening it does not clear it.

Source: docs/attention-and-alerts.md#agent-reports

### Codex shows no models when I dispatch. What do I do?

1. Codex is probably signed out. Run \`codex login\` in a terminal.
2. Reload the dashboard so it reads the model catalog again.

Source: docs/harnesses-and-terminals.md#dispatch-time-model-catalogs

### How do I open the command palette, and can I change its key?

1. Press ⌘K from any page.
2. Type a few letters to jump to a Library asset, a live run, a setting or a command.
3. To change the key, rebind it in **Settings > Keyboard**.

The palette does not search sessions or backlog tasks yet.

Source: docs/ui.md#the-palette-k

### The daemon won't start because port 7317 is in use. What now?

1. Run \`make status\` to find the process id listening on port 7317. It does not say which checkout started that daemon.
2. Run \`lsof -a -p <pid> -d cwd\` to see that daemon's checkout.
3. To replace only that daemon, stop it with \`kill <pid>\`, then start again. \`make down\` and \`make up\` stop the daemons of every checkout.
4. If the daemon still does not bind, run \`make logs\` to read the startup error.

Do not start a second daemon on another port.

Source: docs/troubleshooting.md#the-daemon-will-not-start-because-port-7317-is-already-in-use

### How do I dispatch an agent on a task?

1. Click **＋ Dispatch**, or press \`+\`.
2. Answer the guided questions, or press ⇥ for the ordinary form.
3. Describe the task, pick the repository, and choose **Dispatch now**.

The daemon gives the task its own isolated worktree, so agents never share a working tree.

Source: docs/dispatch-and-backlog.md#dispatch-an-agent

### How do I set up dispatching from inside a Claude Code session?

1. From a built checkout, run \`node dist/cli/mctl.mjs setup\`, or choose **Run full setup** under Headless mode in **Settings > Feature flags**.
2. Check the result with \`node dist/cli/mctl.mjs doctor\`.
3. Open a new Claude Code session.
4. When Claude starts a task for you, the line \`Added by Mission Control\` under its row names what was added to the worker at launch. Press **Show what was added** to read it.

Source: docs/headless-mode.md#claude-session-control-preview

### How do I jump to an agent's conversation by voice?

1. With voice on, say "focus", "switch to" or "swap to" and the agent's name, for example "focus Luna".
2. Mission Control opens that conversation with the caret in its message box.

The command sends nothing and never clears a draft.

Source: docs/voice.md#focus-a-session-by-voice

### How do I give a task a Persona?

1. In Dispatch, open the **Advanced** fold.
2. Pick a **Persona**. The default is **No Persona**.

The Persona's guidance reaches the agent at launch, as part of its standing instructions.

Source: docs/dispatch-and-backlog.md#a-persona-for-the-task

### How do I start a guided tour?

1. Open **Settings > Setup** and select the **Guided tours** tab, or choose **Browse tours** in the ⌘K palette to open the picker.
2. Choose **Start** on a tour's card, or select a tour in the picker to preview it and choose **Start this tour**.

If **Guided tours in Setup** is switched off, the tours are under **Help & tours** at the foot of the Settings sidebar instead. See **Guided tours** in the source below.

Source: docs/ui.md#guided-tours

### How do I stop the backlog autopilot from picking up one item?

1. Find the item on its backlog card, in Sitrep, or in the Line's Backlog drawer.
2. Turn off its on/off switch.

The hold only stops the autopilot: you can still launch the item yourself, and the button then reads **launch anyway**.

Source: docs/dispatch-and-backlog.md#hold-a-backlog-item-back

### How do I launch Sidekick, and what does it cost at most?

1. Open **Residents** (\`#/residents\`).
2. Choose **Launch** on the built-in **Sidekick**.

Sidekick needs no feature flag. It ships on call, so no spend cap limits it: the rolling
iteration and spend caps hold only loop wakes. Its $40 cap per rolling 24 hours applies only to a
copy you put on a loop.

Source: docs/residents.md#built-in-residents, docs/residents.md#on-call-residents

### How do I make plan tasks use a different model from ship tasks?

1. Open **Settings > Models** and find **Task kinds**.
2. On the **plan** row, choose its **Agent**, **Model** and **Effort**.

Each kind's row inherits until you change it.

Source: docs/models.md#task-kinds

### Why is my plan dispatch refused?

1. Open the **Skills** catalog in Settings.
2. Switch on both **HTML Plans** and **Phased Plan**.
3. Dispatch the plan again.

With either skill off, Dispatch refuses a plan and names the missing toggle. Adding a plan to the backlog is always allowed.

Source: docs/dispatch-and-backlog.md#task-kinds

### How do I change a keyboard shortcut?

1. Open **Settings > Keyboard** (\`#/settings/keyboard\`).
2. Find the action and give it a new key.

Every shortcut is rebindable, the ⌘K palette included.

Source: docs/ui.md#the-palette-k

### Can I add a chat to the backlog?

1. Not from Dispatch: a dispatched chat launches at once.
2. To file chats on a schedule, create a Recurring Mission with **Kind** set to **chat**. Each run files a chat into the backlog, and Foreman launches it.

Source: docs/recurring-missions.md#chat-missions

### How do I wipe a resident's memory?

1. Complete and close every run of that resident.
2. Open its profile in **Residents** and choose **View state**.
3. Choose **Reset state** and confirm.

This permanently clears the profile's state files, including auto-memory.

Source: docs/residents.md#durable-profile-state

### How do I keep a resident from waking overnight?

1. Open the resident's profile in **Residents**.
2. Under **Loop and guardrails**, find the **Active hours** card.
3. Check **Sleep outside active hours**.
4. Pick the days, **Wakes at**, **Sleeps at** and a time zone, then save.

Source: docs/residents.md#active-hours

### How do I talk to a resident by a short name?

1. Open the resident's profile in **Residents**.
2. On the **Identity** card, set a **Reference name**.
3. Save. It applies at once, even to a running resident.

Source: docs/voice.md#reference-names

### How do I save a task for later without launching it?

1. Fill in Dispatch as usual.
2. Choose **Add to backlog** instead of **Dispatch now**.

A chat is the exception: it only offers **Dispatch now** and cannot be added to the backlog from Dispatch.

Source: docs/dispatch-and-backlog.md#repository-title-and-backlog-details, docs/dispatch-and-backlog.md#task-kinds

### How do I schedule a task to run every Monday?

1. Open **Missions** from its topbar button, beside Dispatch.
2. Create a mission and set its cadence.
3. Choose **Save & enable**.

Each run files an ordinary backlog task. Missions has no keyboard shortcut.

Source: docs/recurring-missions.md#recurring-missions

### What does a scout task deliver?

1. Dispatch a task with **Kind** set to **scout**.
2. The scout writes self-contained static reports at \`docs/reports/<slug>/report.html\` and submits them.
3. Find them later on the Scouts page (\`#/scouts\`).

Each submitted report is kept as a scout archive.

Source: docs/dispatch-and-backlog.md#task-kinds

### How do I stop Mission Control speaking replies?

1. Open **Settings > Voice** (\`#/settings/voice\`).
2. Under **Spoken replies**, turn off **Speak replies aloud**.

Source: docs/voice.md#mission-control-voices

### How do I give a task a name I can say aloud?

1. Voice addressing is on by default. If you switched it off, its switch is under **Settings > Feature flags > Advanced**. Switching it on explicitly also allows model routing for unclear sentences.
2. In Dispatch, open **Advanced** and fill in **Call sign** (1 to 40 characters).

Warnings under the field explain a hard-to-say name but never block Dispatch. Leave it blank and the task gets an automatic call sign when one is free.

Source: docs/dispatch-and-backlog.md#a-call-sign-for-the-task

### How do I turn on a preview feature?

1. Open **Settings > Feature flags** (\`#/settings/feature-flags\`).
2. Find the feature and switch it on.

It applies at once in every open window, with no Save button or restart.

Source: docs/feature-flags.md#operator-controls

### How do I turn on a skill for my agents?

1. Open Settings (⌘,) and go to the **Skills** catalog.
2. Switch the skill on.

It applies to sessions Mission Control starts or resumes. To include sessions you start
yourself, turn on **Also install for sessions Mission Control didn't start**.

Source: docs/skills-and-settings.md#skills

### How do I turn on achievements?

Achievements are on by default. If they are hidden:

1. Open **Settings > Achievements** and switch on **Show achievements**.
2. If Settings has no Achievements category, the flag is off: open **Settings > Feature flags**, expand **Advanced**, and switch on **Achievements** (\`achievements\`).

Its page is \`#/achievements\`.

Source: docs/achievements.md#turning-it-on

### How do I turn on voice?

1. Voice addressing is on by default. If you switched it off, you can turn it back on under **Settings > Feature flags > Advanced**. Switching it on explicitly also allows model routing for unclear sentences.
2. Open **Settings > Setup > Voice** for microphone access and the speech model.

Source: docs/voice.md#turning-voice-on

### How do I make two reviewers check the same work in parallel?

1. Open the workflow in the Library and use its **Pipeline** view.
2. In an evaluation stage, pick a Persona, then add a second one.
3. Publish the workflow.

See [how an evaluation stage advances](../../docs/workflows.md#evaluation-stage-advancement).

Source: docs/workflows.md#workflow-drafts-and-published-versions

### How do I use Gemini CLI as a harness?

1. Gemini via Antigravity CLI (\`gemini-integration\`) is on by default. If you switched it off, open **Settings > Feature flags**, expand **Advanced**, and switch on **Gemini via Antigravity CLI** (\`gemini-integration\`).
2. Dispatch with Gemini as the agent.

Gemini sessions start on the Agent SDK unless you choose Terminal for it in **Settings > Harnesses**.

Source: docs/sessions.md#session-runtimes-terminal-or-the-agent-sdk

### How do I watch a session's workflow run?

1. Select the session and open its **Workflows** tab (\`y\`).
2. Read the stage ladder: each stage names its members and their status.
3. Choose **Open run** for the run's evidence and timeline on the Runs page.

Source: docs/workflows.md#watching-a-run

### How do I change how many worktree slots a repository can use?

1. Open **Settings > Worktrees**.
2. Change the maximum under **Defaults**, or set a per-repository override.

The change affects future acquisitions only.

Source: docs/worktrees-and-checks.md#settings--worktrees

## Troubleshooting: symptoms

- The daemon will not start because port 7317 is already in use: \`docs/troubleshooting.md#the-daemon-will-not-start-because-port-7317-is-already-in-use\`
- The daemon says the state home is already owned: \`docs/troubleshooting.md#the-daemon-says-the-state-home-is-already-owned\`
- The dashboard freezes for seconds or minutes at a time: \`docs/troubleshooting.md#the-dashboard-freezes-for-seconds-or-minutes-at-a-time\`
- Chrome is blank when forwarding a Linux daemon to a Mac: \`docs/troubleshooting.md#chrome-is-blank-when-forwarding-a-linux-daemon-to-a-mac\`
- A Claude session stays grey, or its status looks stale: \`docs/troubleshooting.md#a-claude-session-stays-grey-or-its-status-looks-stale\`
- Every Claude turn prints a hook error with \`MODULE_NOT_FOUND\`: \`docs/troubleshooting.md#every-claude-turn-prints-a-hook-error-with-module_not_found\`
- An MCP server I added is missing from a dispatched Claude session: \`docs/troubleshooting.md#an-mcp-server-i-added-is-missing-from-a-dispatched-claude-session\`
- Playwright cannot find Chromium: \`docs/troubleshooting.md#playwright-cannot-find-chromium\`
- iTerm2 is installed but sessions are missing or actions are denied: \`docs/troubleshooting.md#iterm2-is-installed-but-sessions-are-missing-or-actions-are-denied\`
- The end-to-end suite has no build to serve: \`docs/troubleshooting.md#the-end-to-end-suite-has-no-build-to-serve\`
- A scout or ensemble dispatch is refused, or the daemon says the MCP bundle is behind: \`docs/troubleshooting.md#a-scout-or-ensemble-dispatch-is-refused-or-the-daemon-says-the-mcp-bundle-is-behind\`
- A legacy Treehouse task or check cannot clean up: \`docs/troubleshooting.md#a-legacy-treehouse-task-or-check-cannot-clean-up\`
- A Worktrees action says the preview is stale: \`docs/troubleshooting.md#a-worktrees-action-says-the-preview-is-stale\`
- A session says exited but its task or workflow has not settled yet: \`docs/troubleshooting.md#a-session-says-exited-but-its-task-or-workflow-has-not-settled-yet\`
- Resource protected by organization SAML enforcement: \`docs/troubleshooting.md#resource-protected-by-organization-saml-enforcement\`
- A desktop binary update is unavailable or fails verification: \`docs/troubleshooting.md#a-desktop-binary-update-is-unavailable-or-fails-verification\`
- Mission Control quits right after an update, or an update keeps rolling back: \`docs/troubleshooting.md#mission-control-quits-right-after-an-update-or-an-update-keeps-rolling-back\`
- The Dock offers "Stop running in background" for an app I quit: \`docs/troubleshooting.md#the-dock-offers-stop-running-in-background-for-an-app-i-quit\`
- Mission Control is not open anymore, or an update relaunch fails: \`docs/troubleshooting.md#mission-control-is-not-open-anymore-or-an-update-relaunch-fails\`
- A repository-enabled Persona is blocked: \`docs/troubleshooting.md#a-repository-enabled-persona-is-blocked\`
- SDK sessions, checks or Git subprocesses run slowly on macOS: \`docs/troubleshooting.md#sdk-sessions-checks-or-git-subprocesses-run-slowly-on-macos\`

## The docs

Every guide \`copilot_search_docs\` and \`copilot_read_doc\` can open, by file. Read a section as \`docs/<file>.md#<anchor>\`.

- \`docs/achievements.md\`: Achievements
- \`docs/app-name-migration.md\`: macOS app-name migration
- \`docs/architecture.md\`: Architecture overview
- \`docs/archives.md\`: Archives
- \`docs/attention-and-alerts.md\`: Attention, alerts, and away mode
- \`docs/background-service.md\`: Background service
- \`docs/cli.md\`: mctl command line
- \`docs/configuration.md\`: Configuration and commands
- \`docs/copilot.md\`: Copilot
- \`docs/database-and-migrations.md\`: Database and migrations
- \`docs/demo-mode.md\`: Demo mode
- \`docs/desktop-and-packaging.md\`: Desktop shell and packaging
- \`docs/dispatch-and-backlog.md\`: Dispatch, backlog, and task sources
- \`docs/dispatch-and-runtimes.md\`: Dispatch and runtimes
- \`docs/ensembles.md\`: Multi-agent ensembles
- \`docs/enterprise-packages.md\`: Enterprise package recommendations
- \`docs/event-stream.md\`: Event stream
- \`docs/feature-flags.md\`: Feature flags
- \`docs/foreman.md\`: Foreman
- \`docs/glossary.md\`: Glossary
- \`docs/harnesses-and-terminals.md\`: Harnesses and terminal backends
- \`docs/headless-mode.md\`: Claude-session control
- \`docs/inspector-and-shipping.md\`: GitHub Inspector and shipping
- \`docs/library-and-line.md\`: The Library and the Line
- \`docs/managed-plans.md\`: Managed repository plans
- \`docs/models.md\`: Models, and per task kind dispatch defaults
- \`docs/observability-action-manifest.md\`: Phase 5 operation manifest
- \`docs/observability-actions.md\`: Primary actions and safe error telemetry
- \`docs/observability-dashboards.md\`: Grafana dashboards and demo
- \`docs/observability-workflows.md\`: Workflow telemetry and the Phase 5/6 handoff
- \`docs/observability.md\`: Observability and telemetry
- \`docs/outcome-ledger.md\`: Outcome ledger
- \`docs/overview.md\`: Product overview
- \`docs/owned-runtimes.md\`: Owned runtimes and integration repair
- \`docs/pi-extension.md\`: Pi extension
- \`docs/pi-telemetry.md\`: Pi telemetry installation
- \`docs/pipelines.md\`: Pipelines (external SDLC engines)
- \`docs/plugins.md\`: Plugins
- \`docs/README.md\`: Mission Control documentation
- \`docs/recurring-missions.md\`: Recurring missions
- \`docs/release-verification.md\`: Signed release production and verification
- \`docs/repo-setup.md\`: Agent setup for a repository
- \`docs/repository-memory.md\`: Repository memory
- \`docs/repository-review-workloads.md\`: Repository review workload foundation
- \`docs/residents.md\`: Residents
- \`docs/security.md\`: Security
- \`docs/session-lifecycle.md\`: Session lifecycle
- \`docs/session-settings-inventory.md\`: Session settings coverage inventory
- \`docs/sessions.md\`: Sessions and conversations
- \`docs/setup.md\`: First-run setup
- \`docs/skills-and-settings.md\`: Skills and settings
- \`docs/storage.md\`: Storage
- \`docs/task-shaping.md\`: Task shaping
- \`docs/tasks-and-scheduling.md\`: Tasks, queues, and schedules
- \`docs/telemetry-analytics.md\`: Analytical telemetry
- \`docs/test-temp-dirs.md\`: Test temp directories
- \`docs/troubleshooting.md\`: Troubleshooting
- \`docs/ui.md\`: User interface
- \`docs/upstart.md\`: Running Mission Control at Upstart
- \`docs/voice-spike-findings.md\`: Voice spike findings
- \`docs/voice.md\`: Voice addressing
- \`docs/work-queues.md\`: Work queues and backlog autopilot
- \`docs/work-streams.md\`: Work streams
- \`docs/work-units.md\`: Work units
- \`docs/workflow-system.md\`: Workflows, personas, actions, and ensembles
- \`docs/workflows-v2.md\`: Workflows V2
- \`docs/workflows.md\`: Workflows, Personas, and session actions
- \`docs/worktrees-and-checks.md\`: Worktrees and checks
`;

/** The sha256 of `COPILOT_DIGEST`, hex. A run that pinned another hash is running older knowledge. */
export const COPILOT_DIGEST_HASH = "0a63b479e90ab21c39fe2055d7801b24868f576860929f062d52e53d7101e1a9";
