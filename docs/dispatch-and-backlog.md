# Dispatch an agent

The dashboard isn't just a mirror - you can launch new agents from it. Click **＋
Dispatch** or press <kbd>+</kbd> to start the guided pass, answer its questions (or press
<kbd>⇥</kbd> to use the ordinary form), and describe the task. For a harness-owned task the
daemon:

1. provisions an **isolated worktree** for the task from the daemon's
   [native pool](worktrees-and-checks.md#native-pools), or a disposable `git worktree` on a
   fresh `harness/…` branch when native pools are disabled or refuse for capacity, so
   agents never share a working tree,
2. resolves the chosen harness's [session runtime](sessions.md#session-runtimes-terminal-or-the-agent-sdk)
   at launch, then takes exactly one path. **Terminal** launches the agent
   (`claude`/`codex`/`pi`) in a terminal home rooted there - a named multiplexer home when
   one is installed (tmux adds a second **shell pane split beside it** for ad-hoc
   git/build/inspection), or a terminal tab in that worktree when no multiplexer is
   available. It waits for that exact discovered session to become ready, verifies it is
   still live, and injects your task as its first prompt. Pi instead receives both a
   generated session ID and the task through its native positional launch message, which Pi
   submits after initializing its TUI. Mission Control binds that generated ID for later
   transcript attribution without waiting for Pi's lazily-created session file or injecting
   the prompt into the pane a second time. Because that launch message is Pi's only channel,
   it is also where Pi is told about [repository memory](repository-memory.md): when the
   worktree carries a `.agents/memory/MEMORY.md`, one pointer line is composed ahead of your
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
[the first turn of a dispatched session](sessions.md#the-first-turn-of-a-dispatched-session-shows-your-request-not-the-whole-launch-prompt)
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
**Terminal**, which keeps the compatibility path: `conduct-ts engineer --idea "<intent>"` opens in
a real terminal rooted at the repository, with live stdin and inherited `CLAUDECODE` removed so
Conductor is not nested inside the daemon's Claude session. Current provider versions cannot carry
the reserved run through that launcher, so a new commissioned Terminal dispatch refuses before
spawn and directs the operator to Managed Agent SDK. Existing uncommissioned Terminal tasks remain
compatible. An SDK preflight or launch error fails
the task visibly and never falls back to Terminal. This setting controls only the Engineer host;
Conductor's background build daemon keeps its own tmux supervision.

Conductor owns worktree creation and every downstream agent, model, and effort choice in both
modes. Agent, Model, Effort, attached repositories, After work, and the generic runtime picker
therefore remain unavailable for Pipeline. A [Persona](#a-persona-for-the-task) chosen under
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

## Filling Dispatch by voice

With [Voice form fill](voice.md#voice-form-fill-preview) enabled, say “Dispatch” outside
an editor. You can continue with the task in the same breath. Dispatch identifies a resumed
draft and fills **Repo**, **Task**, **Kind** (also called “ship type”) and explicitly spoken
**Labels**. Say “label it auth” to add a new label. Only indexed primary repositories are
offered. Additional repositories, attachments and advanced controls stay manual.

A request like “Dispatch fix login in demo repo using GPT Sol 6.2 at high effort” also
sets **Model** and **Effort**. Dispatch looks up the spoken name in the same catalog as
the Model picker and selects the compatible agent when the match is unique. Include
the harness in the request if it offers a model also available on another harness,
for example “GPT 5.6 Sol on Codex”. Effort must be available for the model that will
launch. Follow up with “actually use medium effort” to change only **Effort**. Say
“clear the model override” or “clear the effort override” to restore that field's default.

**Check Model** or **Check Effort** means Dispatch needs clarification. A rejected
model-and-effort pair leaves both selections in place and marks both for clarification.
Repeat the pair to correct both together. If a highlighted field blocks a voice send,
say the correction or edit the field in the retained draft, then send again. Manual
changes take precedence over a reply already in flight.
See [Sending Dispatch by voice](voice.md#sending-dispatch-by-voice) for the spoken commands
and countdown.

If Dispatch attempts a task write and cannot confirm its outcome, it keeps the draft and
disables resubmission. Check Fleet and the backlog for the original task before clearing
the draft. A confirmed refusal leaves the draft available to retry.
Voice fill remains scoped to the ordinary single-task draft.

## The guided pass

The form has eight controls, and for most dispatches five of them are already right. Guided
dispatch asks the four choices that start the work as a keyboard pass inside that same dialog,
then hands over the ordinary form with the answers set and the caret in the task box:

| Step | Choices | Keys |
|---|---|---|
| **Repo** | every repository in the workspace, seeded from the last dispatch | type to filter by repository name, <kbd>↑</kbd><kbd>↓</kbd> to move, <kbd>↵</kbd> to take the highlighted repository |
| **Kind** | ship, scout, plan, pipeline in a conductor-enabled repository, chat, bugfix, and document | <kbd>p</kbd>, <kbd>t</kbd>, <kbd>l</kbd>, <kbd>e</kbd>, <kbd>c</kbd>, <kbd>b</kbd>, <kbd>d</kbd>, arrows plus <kbd>↵</kbd>, or a position digit |
| **Harness** | Claude Code, Codex, Pi | <kbd>c</kbd>, <kbd>x</kbd>, <kbd>i</kbd>, arrows plus <kbd>↵</kbd>, or a position digit |
| **After work** | the kind's dispatch default, None, or any active published Workflow | <kbd>d</kbd>, <kbd>n</kbd>, the printed Workflow letter, arrows plus <kbd>↵</kbd>, or a position digit |

A common dispatch is <kbd>+</kbd> <kbd>↵</kbd> <kbd>p</kbd> <kbd>c</kbd> <kbd>↵</kbd>, then
the task. Digits are ordinary filter characters during Repo and position shortcuts in the
three closed lists. <kbd>⌫</kbd> deletes from the Repo filter; in later steps it goes back one
question and un-answers it. <kbd>⇥</kbd> leaves the pass from any step, keeps every answer so
far, and focuses the task box. <kbd>⌘↵</kbd> dispatches from the form as before.

<kbd>Esc</kbd> is progressive from every question: the first press ends the guided pass and
leaves the answers in the ordinary form; a second closes Dispatch. During Repo, the existing
combobox consumes that first press to dismiss its list and the pass ends with it. The three
closed-list questions route the same first press through the dialog.

Guided dispatch is **on by default**. An installation that never chose a value picks it up on
upgrade, while an explicit off choice stays off. The switch in the modal's header is the one
to reach for mid-dispatch, and it appears only on a single-agent dispatch: Ensemble, backlog
edits, and the See the work tour have no questions for it to ask. **Settings → Dispatch** is its durable home: it carries the same
checkbox, deep-links at `#/settings/dispatch`, and puts the preference in ⌘K under **Guided
dispatch**, where a search result flips it in place. Both surfaces write one value, so they
cannot disagree.

Nothing moves while it runs. The modal keeps its width and every field keeps its position;
the questions float over the control they are about, the way that control's own dropdown
would, and everything else recedes. A strip under the header carries the answers, each one a
button that goes back to its question, and it leaves when the pass does - so the form you
finish in is the ordinary one.

**The mouse works too, everywhere it looks like it should.** Click an option in the list, or
click an answered rung to go back to it, or ignore the list entirely and use the field's own
control - the question it is about stays live, and using it answers it and moves the pass on
just as the keyboard would. **Clear** puts the form back where it opened, which for a guided
dispatch means back at the first question. The Task box is inert while those questions own
the dialog, but image drops are not: drop an image anywhere on the window and it attaches to
that same Task draft without advancing the pass.

Closing the modal is not an undo. Reopening resumes at the current question with the
answered rungs and form values intact; if the pass already handed over, it reopens on that
completed form without asking the questions again. **Clear** starts the pass over, and a
successful **Dispatch now** or **Add to backlog** starts the next task with a fresh pass.

**It is a different way to fill the form, never a second opinion about what a dispatch
means.** Every answer is written through the same control the form offers, so the rules below
still apply exactly as they are written - including the kind-to-after-work rule, which is why
Kind is asked before After work: scout and chat move the selection to **None**, while plan
selects **Plan Validation**, bugfix selects **Bug Fix Review**, and document selects **Documentation Review**. The question names the kind
and explains its selected workflow.

Two dispatches never run it: editing a task already in the backlog, whose answers exist
already, and **Ensemble**, whose body replaces Crew and After work outright. The switch is not
offered in either - it appears exactly where flipping it would do something, so it is never a
control that saves a preference and visibly does nothing. Settings is its durable home.

## A Persona for the task

Every kind the Dispatch form offers has an **Advanced** fold between the crew row and **After
work**. It starts collapsed, and its summary names the task's Persona (and, for a plan, its
[plan storage](managed-plans.md)). Opening it offers **Persona**: **No Persona**, which is the
default for every kind, or any live Persona from the [Library](workflows.md). Built-in Personas
are offered too; one shadowed by a Persona of your own with the same name is not.

The Persona's guidance is delivered when the agent launches, as part of the session's [standing
instructions](skills-and-settings.md): a `## Persona: <name>` section, followed by the Persona's
Markdown, appended after any repository standing instructions. The Markdown is kept as written
except that blank lines before it and whitespace after it are dropped, since the heading and
separators stand in for them; everything else, including the indentation of a code block it opens
with, reaches the agent unchanged. It rides the same channel those do for the harness and runtime
the task launches on - a system prompt append on Claude, developer instructions on Codex in the
Agent SDK, and the head of turn one on a pair with no channel of its own - so the agent reads it
once. It reads it before your request, except in the managed Pipeline host's fallback described
below. When no repository rules apply, the Persona section is the whole block. The form's
**Standing instructions will be sent** note previews the composed text, Persona included, and the
session's **See standing instructions** chip shows what the launch actually sent; a resume replays
that record.

The task stores the Persona's id, not a copy of its text. Like the model and effort, a backlogged
task reads the Persona as it stands when it launches, so an edit made while the task waits reaches
it. A Persona archived or deleted while the task waits refuses the dispatch with the reason. The
reason stays on the task's backlog card and backlog autopilot passes the task over, so it cannot
hold up the work behind it; reopen the task and choose another Persona or **No Persona**, which
clears the reason and returns the task to autopilot. Saving a task with an archived Persona it
already carries is allowed, so an unrelated edit is never blocked by it.

A Persona is only delivered at launch, so a task that names one cannot be
[handed to an agent that is already running](#hand-a-shelved-task-to-an-agent-thats-already-running):
the drag is refused and backlog autopilot dispatches it into a fresh session instead.

**Pipeline** carries a Persona to its managed Agent SDK Engineer host, on that session's own
channel. Turn one still opens with the Engineer skill invocation, so if the channel turns out to
be unusable the Persona section is placed at the end of turn one, after the complete Engineer
prompt - the invocation, your request, the plan discovery and the launch context - rather than in
front of it, where it would stop the skill from running. The Persona is never written into any
idea Mission Control hands Conductor. Only the Engineer host receives it: the agents Conductor
starts later are Conductor's to configure. The Terminal host is Conductor's own CLI, whose only
input is its idea (your request and the plan discovery Mission Control adds to it), so it has no
channel for a Persona: a pipeline task with one refuses to launch there, saying to switch
**Settings → Conductor → Launch runtime** to Managed Agent SDK or choose **No Persona**.
Repository standing instructions are not part of a Pipeline launch, so for a Pipeline task the
**Standing instructions will be sent** note previews the Persona alone for the managed host, and
nothing for the Terminal host.

A [resident](residents.md) takes its Persona from its profile and never from this field. MCP
`create_task` and `update_task` do not accept a Persona yet; `get_task` reports a task's
`personaId`.

## A call sign for the task

With the **Voice addressing** flag on (the default), **Advanced** also offers a **Call sign**: a short name
you can say to address the task's session by [voice](voice.md#spoken-names). It is optional, 1 to
40 characters, and every kind offers it. Under the field, the sentence you would say ("**Alice,**
check the build") sits above a four-step meter that loses a step for each warning: an everyday
word, a name that sounds like another agent's, one short syllable, or a voice command. The
warnings explain and never block; **Dispatch** stays enabled whatever they say. Closed, the fold's
summary names the call sign beside the Persona.

Echo and Nova, the voice practice agents' names, are reserved for them. **Dispatch** or **Save**
with either is refused, and the form shows why and keeps your draft. See
[Call signs](voice.md#call-signs).

Left blank, the task is given a call sign as it launches when a safe one is free: a distinctive
name no other agent is heard as, from a short built-in list. If every safe name is taken, it
launches without one. Your own call sign is always kept. See
[Automatic call signs](voice.md#automatic-call-signs).

A call sign is not the title and changes nothing the launch provisions. It is annotation, like
priority: an update may set or clear it while the agent runs (a resident's task takes none; see
[Call signs](voice.md#call-signs)), and with the
[inbox](attention-and-alerts.md) naming rule and voice both on it is the name the review modal,
question cards outside the inbox and alerts print for the session. The inbox prints it in quotes
beside the title instead; see [One name for an agent](attention-and-alerts.md#one-name-for-an-agent). [Call signs](voice.md#call-signs) covers
when it also titles the session's card.

A task in the backlog answers to its call sign only once it launches. From then on it is listed
while it runs and while it is hibernated, however long it sleeps. Once it stops it stays listed
for a while, marked not running, and leaves at once if another agent takes the name first;
[who can be addressed](voice.md#who-can-be-addressed) has the rules, including its 24 hours and how
a daemon restart changes them. A call sign already
saved is kept, and read back by the editor, while the preview is off, but names nothing until it
is on again; the field is drawn only while it is on, so a save while it is off leaves the saved one
as it is, even one edited before the preview was turned off.

MCP `create_task` and `update_task` accept `callSign` (null clears it on update), and `get_task`
and `list_tasks` report it.

## Grill me first

**Grill me first** makes a task interview you before it starts its work. It is offered for every
kind this app launches: ship, bugfix, document, plan, scout and chat. When it is on, the task's
intent is delivered with the Library's built-in **Grill** session action in front of the kind's
own contract: the agent asks in rounds, each one `request_plan_decisions` form holding every
question that can be asked so far, with its recommended option listed first and a free-text
**Other**. Facts the agent can look up itself, with its subagents, are never put to you; only
decisions are. There is always at least one round, rounds continue until nothing is left to ask, and
dismissing a round stops the session before the work starts. A round may open with nothing
selected, so an answer is only what you selected or wrote. Grilling rounds are not the review of
anything the task delivers: a plan's review and phased follow-up still come afterwards. Once the
interview is done the task carries on exactly as it would have, with the settled decisions as
part of its request. When it is off, a task is delivered exactly as it always was.

- **Where it is set.** Each kind's default is its chip in the **Grill me first** card on
  **Settings → Tasks**, and every kind starts off. The dispatch form shows a **Grill me first**
  chip in the bar under the **Task** box for every kind that offers it, so one task can differ
  from its kind's default, and the backlog editor can change it while the task is shelved. The
  text opposite the chip says where its value came from: **Follows the ship default**, or
  **Off for this task** with a dot on the chip and a **Reset** that returns it to the default.
  In the backlog editor it reads as the task's own pin, with no Reset. What it does is the
  chip's tooltip.
- **Pinned when filed.** The choice is stored on the task when it is created, so changing a
  default later moves no existing task. A task filed by a task source, a recurring mission or
  MCP `create_task` takes its kind's default. Switching a shelved task between two kinds that
  offer it keeps its choice; switching it in from a kind without it takes the new kind's default.
- **Editing the interview.** The Grill action is the one built-in session action edited in
  place: open it under **Library → Actions**, change its instruction and **Save**, and every later
  grill-first task is sent your text. **Reset to built-in**, in its `⋯` menu, restores the shipped
  instruction. Its name, required skill and completion stay as shipped.
- **It needs the Grill skill.** With Grill me first on, the bundled
  [Grill skill](skills-and-settings.md) must be switched on as well, or the dispatch is refused on
  the form naming it, and a launch that reaches the daemon anyway fails rather than starting an
  interview the agent cannot load. A grill-first task of any kind is granted
  `request_plan_decisions`. Handing one to an agent that is already running is refused before
  its checkout is reset when Mission Control's MCP server is not built, or does not publish
  `request_plan_decisions`.

## Attaching more than one repository

Claude Code and Codex receive launch-time grants for secondary worktrees. Pi is also offered:
its tools have no directory write boundary to widen, so it needs no extra flags. Pi remains
terminal-only; this does not introduce an embedded Pi runtime.

Some work does not fit in one repo: a contract change and its consumers, a lockstep API
migration, an integration that has to land on both sides at once. **+ Add another repo**
under the Repo field attaches secondary repositories to the task.

A [resident profile](residents.md#attaching-more-than-one-repository) can attach the same kind
of repository set to every launch, and Dispatch > Resident can change it for one run.

Mission MCP agents can create the same repository set with `create_task`. Omitting repository
selectors keeps the caller's main checkout as primary. `repository` selects another primary and
`additionalRepositories` attaches secondaries; each accepts an absolute local checkout path or a
directory name that is unique in the workspace scan. A short name with no match is refused with an
absolute-path remedy, while an ambiguous name is refused with every sorted canonical candidate.
Absolute paths need not be under a workspace scan root. The whole set is canonicalized, checked for
collisions and duplicates, and checked against the effective ship harness before any task or
dependency is stored.

One dispatch then produces **one** session, not one per repo:

- Its working directory is the **primary** repo's worktree. Every existing correlation -
  the task/session join, hook and MCP ingest, the report panel - is unchanged, because the
  primary repo stays the task's `repoRoot`.
- Each attached repo gets its **own worktree**, provisioned under that repository's native policy.
  Every worktree starts from its repository's latest default branch, on the **same branch name**,
  which makes the resulting pull requests legible as a single piece of work. See
  [the starting branch](worktrees-and-checks.md#the-starting-branch). The name can be numbered in one
  repository where it is already taken, so the manifest states each repository's branch individually.
- The agent is granted **write access** to all of them at launch: Claude through
  `--add-dir` (and the Agent SDK's equivalent), Codex through its sandbox writable roots.
  The dispatch modal offers the control only for a harness that can hold write access
  outside its own working directory, and the daemon refuses the request for one that
  cannot. Pi does not support it today.
- The task's intent is **prefixed with a manifest**: where each repo's worktree is, which
  one is primary, the branch each is on, and two standing instructions - read each repo's
  own `AGENTS.md`/`CLAUDE.md` before touching it (only the primary's loads automatically),
  and open one pull request per repository actually changed. With a Workflows V2
  workflow the second one says the pull requests wait until the workflow asks for them.

Provisioning is all-or-nothing. If any repo's worktree cannot be created, the ones already
taken are handed back - pooled trees returned to their pools, plain worktrees removed - and
the dispatch fails rather than starting an agent with half its repositories.

Two consequences worth knowing:

- **Foreman needs every repo allowlisted.** Creating a backlog row, or manually dispatching it,
  does not grant Foreman unattended launch authority. The backlog autopilot schedules a multi-repo
  task only when *all* of its repositories are in Foreman's separate allowlist, not just the
  primary. Consent for one project is not consent for another.
- **Multi-repo tasks are dispatch-only.** They cannot be dragged onto an agent that is
  already running. The extra worktrees, and the agent's write access to them, are granted
  when a session launches, and neither harness can widen a running session's write scope.

**Every repository's pull request is tracked separately.** All the urls a pull-request create
command prints are read, not just the first, and the branch poller asks `gh` inside each attached
worktree as well as the primary's - so a pull request opened in the second repository is
adopted for review and counted for completion exactly like the primary's. The card and the
console show one line per repository, naming that repo's pull request and whether it is open
or merged; a repository with none yet says so rather than being left out.

**A multi-repo task completes only when every repository it CHANGED has merged.** A
repository counts as changed when it has a pull request on this task, or when its worktree's
head has moved off the commit its branch was cut at - the primary included, on the baseline
recorded for it when the task was dispatched. A repo whose branch never moved is exempt and
holds nothing up; a pull request closed without merging never satisfies the rule, so the task
stays visible for you to deal with rather than quietly finishing. `Outcome` then names every
pull request that landed, and the outcome link stays the primary's.

Merging itself is unchanged. Each pull request still merges on its own verdict, whenever it
alone is ready - there is no coordinated cross-repo merge, so siblings can land minutes apart
and the task's own completion is what tells you the whole piece of work is in.

A post-merge retro follow-up copies this exact repository set from its completed source task,
but none of the source worktrees, branches, pull-request bindings, or outcomes. Approved memory
changes therefore open one new pull request per repository changed by the retro, while an
unchanged attached repository opens none. The source task and all of its merged reviews remain
complete and untouched.

**Every repository you changed gets its own full review.** When the session's work reaches a
workflow - the Foreman completion boundary, or your own submit - Mission Control starts one
review run per repository the task changed, and they run at the same time. A repository the
task never touched gets no run at all, and never appears as one. Each run reviews that
repository's worktree, pins that repository's pull request, spends its own repair budget, and
gates that repository's merge and nothing else: a finding in one repository restarts that
repository's review alone, and a review still in progress never holds up a sibling
repository's pull request. Which repositories count as changed is the same rule completion
uses, with one deliberate difference - a worktree nothing has read yet is reviewed rather
than skipped, because shipping unreviewed work is the worse mistake.

The card and the console header then show **one workflow chip per review**, each naming its
repository, so two reviews of one session are never mistaken for one. A single-repo task's
chip is unchanged and carries no repository name. A [Workflows V2](workflows-v2.md) run is one run
for all of the task's repositories instead, with one pull request in each it changed.

The one thing the reviews share is the agent's turn. They deliver into one pane, so at most
one of them types into the session at a time and the others queue explicitly until the turn
is free - a queued review says so rather than appearing stalled.

**Model** starts on the default configured for the chosen harness (see [Default
model](#default-model)) and names it, so you can see what the task will run on without
opening Settings. Pick a different one to override it for this task alone - more
horsepower for a gnarly refactor, something cheap and fast for a one-line fix - and the
daemon passes that model through the selected runtime (`--model <id>` in a terminal,
the driver's model option on the Agent SDK). Switching **Agent** resets the model,
since model ids are harness-specific. Leaving the named **Default - …** choice selected
stores no model at all rather than pinning today's, so a task you shelve now picks up the
default in force when it's actually dispatched.

**Effort** sits immediately after Model and follows the same rule: it starts on the
chosen harness's default, can be overridden for one task, and switching Agent resets it.
Terminal-runtime Claude launches with `--effort <level>`; an embedded Claude launch passes
the same selection through the SDK and can change it live. Codex receives the corresponding
`model_reasoning_effort` launch override; Pi receives `--thinking <level>`. Leaving the
named **Default - …** choice selected keeps the task tied to the effort default in force
when it launches.

**After work** can arm any active published Workflow for the task. You can make that
selection and add the task to the backlog while Foreman is off. When the task is dispatched,
Foreman must be enabled and the selected harness must support its completion boundary; the
Workflow is then bound to the session and starts when Foreman reports **Complete**. A
[Workflows V2](workflows-v2.md#a-task-with-a-v2-workflow) workflow doesn't need Foreman: the session
hands in its own work, and Mission Control does it when the session forgets.

**Settings → Tasks** has an **After work** card with one row per task kind Mission Control
launches: ship, bugfix, document, plan, scout and chat. Each row picks that kind's Workflow.
Pipeline has none, because Conductor owns what runs after its work. Each row holds one of three
answers:

| Row | What a new task of that kind arms |
| --- | --- |
| **Built-in default (…)** | The kind's built-in, named in the label: **No-Mistakes Review** for ship, **Bug Fix Review** for bugfix, **Documentation Review** for document, **Plan Validation** for plan, and **None** for scout and chat. A plan pinned to local storage always arms **Local Plan Validation**. Nothing is stored, so a later build that changes a built-in reaches the row. These are V1's, or V2's once you [made V2 the default](workflows-v2.md#make-v2-the-default). |
| A published Workflow | That Workflow, for example your own copy of a built-in. Any active published Workflow may be chosen for any kind. |
| **None** | Nothing runs after the work. |

A row stores the workflow identity rather than today's version, so each new binding takes the
newest immutable version published at the time (see
[Built-in workflows](workflows.md#built-in-workflows)) while older bindings stay pinned. A row
is read when a task is filed: changing it reaches the next task, and a task already in the
backlog keeps the Workflow it was filed with. A Workflow a row names cannot be archived or
deleted until the row changes; the refusal names the kinds that use it.

The rows reach every creation path that leaves the Workflow unnamed: the dispatch form, a
`POST /api/tasks` without `workflowId`, MCP-created tasks, and task-source sweeps. An explicit
Workflow or an explicit **None** always wins.

Choosing a kind in the dispatch form preselects that kind's row. Returning to **ship**
restores the selection a switch put aside, without waiting for the settings fetch. A manual
after-work choice clears that restoration, so returning to ship does not overwrite it. Rows
are defaults, not locks: choose **None** to opt out, or select another published
workflow. Bugfix and Document share Ship's dispatch, backlog scheduling, deferred PR
handoff, PR follow-through, and recovery, while adding their own task guidance and default
workflows.

In a Recurring Mission, choosing **bugfix**, **document** or **plan** also preselects its row,
while a saved mission retains its explicit workflow or None. Returning from a kind default
restores the prior mission choice, including None; an explicit after-work edit cancels that
restoration. Ship keeps the mission's own choice, which starts on None (see
[Recurring missions](recurring-missions.md#the-after-work-handoff)).

## Task kinds

The **Kind** picker in Dispatch chooses what the task delivers. **ship** is the default. The
other kinds change what the agent is told and what counts as finished.

**bugfix** performs a deep root-cause investigation and reproduces a reported issue where
practical before framing options, then produces a reviewable diff. Before proposing approaches
through `request_input`, it evaluates whether the bug belongs to an unnecessary edge case,
behavior, or feature that could be removed, simplified, or avoided (including that path with
tradeoffs when warranted alongside targeted fixes), and pauses for the operator's chosen path
before implementing and verifying the change; see
[Task completion contract](agent-guides/architecture.md#task-completion-contract) for the full
sequence and multi-turn handoff boundary. Its default
[Bug Fix Review](workflows.md#built-in-workflows) workflow checks root cause, regression proof,
and code risk before the pull request; explicit workflows and None still win.

**document** writes or maintains repository documentation and produces a reviewable diff.
It is available in Dispatch, backlog, Recurring Missions, and task sources, with per-kind
harness/model defaults in [Settings > Models](models.md#task-kinds). Its default
[Documentation Review](workflows.md#documentation-review) checks the documentation before the
ordinary PR handoff; explicit workflows and None still win. Ship remains the global kind default.

The initial turn completes the documentation, focused verification, and applicable evidence
registration, then hands off to Mission Control before commit, push, PR, or CI work. It shares
Ship's PR follow-through and recovery. Documentation is its intended deliverable, so a docs-only
diff is not suppressed as an incidental review artifact.

**chat** starts a conversation rather than a delivery. The task box becomes **What would you
like to talk about?**, and that opener is required and delivered exactly as written. A chat
launches immediately from the manual single-agent Dispatch form. It cannot be added to the
backlog, carry dependencies, be created by a task source, or be selected for an Ensemble
member. The one exception is a [Recurring Mission](recurring-missions.md#chat-missions): a
mission may name **chat**, and each run files a chat into the backlog that Foreman launches in a
fresh session like any other run. Mission Control adds no task-kind prompt appendix, artifact, or archive
contract. Chat agents can still schedule separate work with Mission MCP's `create_task` and
launch it with `dispatch_task`; both tools are pre-approved on chat launches. These tasks use
the ordinary backlog and dispatch checks while the original conversation stays a chat.

With **After work** left at **None**, chat completion stays human-ended. Foreman can recognize
that the agent has answered, but it does not offer or send an automatic completion action; the
session stays live for later turns until you choose **Complete**. If you explicitly select a
Workflow, that Workflow follows the same completion boundary and safeguards as other work.

**resident** is not a choice in the Kind picker. A resident task is launched only from a
[resident profile](residents.md), through **Dispatch > Resident**, and every other creation path -
Single agent Dispatch, MCP `create_task`, a Recurring Mission, a task source, the backlog editors -
refuses it. It always runs in the Agent SDK with its profile's harness, model and effort, receives
its Persona and instructions as standing instructions, and, like chat, ends only when you choose
**Complete & close**.

**scout** also changes what "finished" means for that task: a scout is asked, in its own
prompt, to write self-contained static reports at `docs/reports/<slug>/report.html`, one
directory per report, and submit them. Normal completion requires at least one complete report
and verifies every explicit submission as a durable [scout archive](archives.md). If the report is unavailable, the operator
must separately confirm **Close without report** after seeing the archive warning. Its worktree
is not reclaimed by completion, so the answer remains available for explicit cleanup. No pull
request is expected, and the conversation is not archived.

**plan** changes what the agent is told, the way scout does, and in the opposite direction. A
plan task's intent arrives exactly as you wrote it, followed by a contract that hands the work
to the [HTML Plans skill](skills-and-settings.md). In repository mode, save Markdown at
`docs/plans/<name>/plan.md` and generate `plan.html` for review; HTML enters the checkout only
when the plan's pinned policy opts into HTML publication. In local mode, save the complete
Markdown and HTML bundle in Mission Control's repository-scoped local plan store, with no
checkout files. See [managed plans](managed-plans.md#tools-and-storage) for the local path
and managed tools.

In either mode, ask for the review - and for every open choice in it - through
`request_plan_decisions` rather than in prose, and end the root plan's first review with the phased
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

With [Grill me first](#grill-me-first) on, a plan task interviews you before it drafts. The
plan contract above follows the interview unchanged, review and phased follow-up included.

A repository plan with a bound workflow finishes its approved artifacts and requested scheduling, then
ends its planning turn before creating a PR. Foreman judges that planning boundary and starts
the automatic workflow; its PR action owns publication. With no workflow bound, Phased Plan
creates the PR directly. The skill refreshes ownership with `get_plan_publication_context`;
manual bindings keep their manual submission boundary, and an unavailable read does not permit
direct publication. Artifacts still must be committed and pushed before phase tasks are
scheduled. Those tasks depend on the planning session and remain blocked until the planning
PR merges, when their referenced paths become available on the default branch.

The plan also **outlives the checkout it was written in**. When anything is about to destroy
that checkout - Reclaim, Remove, Cancel, Reschedule, or the startup pass after a restart the
agent did not survive - the plan directories this task wrote are captured into the
[archive library](archives.md) first, as ordinary files on your machine that stay readable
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
[GitHub Inspector](inspector-and-shipping.md#only-our-pull-requests) from the pipeline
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

## Repository, title and backlog details

The repo picker is a **searchable index of your workspace** - the daemon scans the directories
listed in the **Repositories** family of **Settings → Setup**, seeded with `~/workspace`, `~/code`, `~/dev`, and
`~/upstart`, for git checkouts. `MISSION_WORKSPACE_DIRS` remains the colon-separated launch-time
override. Select the repo to base the task on rather than typing a path. Type to filter;
arrow/enter to pick.

The picker never waits on a rescan it does not need. The daemon answers from its last scan of
the same directories to the same depth - kept in `repo-index-cache.json` in the state directory,
so it survives a restart - and walks the disk again behind that answer once the scan is older
than `MISSION_REPOS_CACHE_MS` (30 seconds by default). Walks of the same directories never overlap: readers share the
walk in progress, and every Dispatch open that arrives during one shares a single walk queued
behind it. The form opens on the newest list this window has received, and on every open it also
asks for a scan that starts after the request. When that answer arrives it replaces the list, so a checkout you
cloned a moment ago is offered without waiting out the cache. Lists are ordered by when their
scan started, not by when they arrived, so a slow answer from an older scan never puts a
repository back or takes one away. Saving a change to the indexed directories, or
restoring settings, makes every open window forget its list - including a Dispatch form already
on screen, and a window that was disconnected at the time, which catches up when it reconnects -
so no picker offers a repository from a directory you just removed. The field reads **indexing workspace…** only when the window holds
no list and no scan has answered yet.

When the index has answered and holds no repository - a new install with nothing cloned into an
indexed directory - the field reads **0 repos found** and the form shows the **Clone your first
repository** card under it (see [Clone repositories from GitHub](configuration.md#clone-repositories-from-github)
and [Your first repository](setup.md#your-first-repository)). With cloning switched off under
**Settings > Feature flags > Advanced**, it says **No repositories on this machine
yet.** under the field instead, with **Set up repositories**, which closes the form (the draft survives) and opens
the Repositories family at its add-directory control. A GitHub repository typed or pasted where a
checkout goes - `owner/name`, a `github.com` address (a copied `/tree/main/...` link included) or
a `git@github.com:` clone address - is explained before submit with cloning switched off, even while the picker lists checkouts it matches:
**That is a GitHub repository. Mission Control dispatches into a checkout on this machine.**, with
the same door (with cloning on, the clone row below replaces the note). The one exception is text that is exactly an indexed checkout, surrounding spaces
aside: that is a checkout, so it gets no note. Taking a checkout from the list ends the note the
same way. Nothing changes on submit, so the daemon still refuses a path that is not a
checkout. A disabled **Dispatch now** or **Add to backlog** says what it is waiting for on hover
and focus: **Choose a repository first**, then **Describe the task first**. The empty fleet,
while Setup reports no repository, offers **Dispatch your first agent** and **Set up
repositories** under its usual sentences. With cloning on (the default) both lead to the first-run card; with
cloning switched off, **Dispatch your first agent** opens the form with the empty-index note and
**Set up repositories** opens the add-directory control.

[Cloning from GitHub](configuration.md#clone-repositories-from-github) is on by default, which
adds three things to the Repo field. On a first run, the **Clone your first repository** card
shows in the Repo step instead of the note: a GitHub name or address is cloned into a clone folder
you confirm, trusted in the same click if you tick it, and the checkout then fills the Repo field
with the clone's done row, and the agent configuration it carries, still under it (Guided resumes
at Kind). On any install, a first run included, a GitHub name or address typed into the field gets
a clone row under it in place of the GitHub-name note, and **Dispatch now** becomes **Clone and
dispatch**: the repository is cloned first and the task is filed against the checkout it lands in;
see [Clone from the Repo field](configuration.md#clone-repositories-from-github). And the list
opens with **On this machine** first and **On GitHub** under it: your 30 most recently pushed
repositories with nothing typed, a search of your account and organizations from two characters, a
row already on disk marked **already on disk** and taking its checkout; see
[The GitHub group in the picker](configuration.md#clone-repositories-from-github). Switching cloning
off restores the flat local list, the notes and the plain button labels.

That Setup family is also where the index is maintained; see
[Repositories in the setup guide](setup.md#repositories). This same repository picker is reused by Dispatch,
**Standing instructions**, and **Task sources**. **Settings → Trust** has its own list, with the
picker's name matching and labels; when that list refreshes is described under
[Trust](skills-and-settings.md#trust-who-may-act-in-which-repository).

Each row is the checkout's **directory name**, not its path: every repo under one workspace
root shares a long leading prefix, and a list of paths as narrow as the field ellipsizes away
the only part that tells two rows apart. The full path is on the row's tooltip, and it is
still what the field itself holds.

Where two offered checkouts share a name, those rows add **one more folder name** underneath -
never a path, which would put the shared prefix straight back: `~/a/api` and `~/b/api` are
told apart by `a` and `b`. Which folder that is gets chosen rather than fixed - the colliding
rows walk up together and stop at the first level whose names actually differ, so
`~/x/shared/api` and `~/y/shared/api` are labelled `x` and `y` instead of `shared` twice. A
group that never separates falls back to the immediate parent, and a checkout with no folder
above it at all carries no second line rather than a stand-in for one - a stand-in would be a
path. The full path is still one hover away.

It opens on **the repo your last dispatch went to**, since work comes in runs - three
tasks into the same checkout, then a switch - and that's one fewer field to fill in for
every task but the first. The seed is remembered per-machine and survives a reload, and
it moves only when a *new* dispatch is accepted (shelving counts; saving an edit to an
old backlog task doesn't). It's a starting point, not a lock: type or pick another and
that repo becomes the seed instead.

Leave **Title** blank and the daemon names the task for you: a fresh, tool-less Claude call on
Haiku, using the Agent SDK transport by default, summarizes your task text into a few words - "Fix flaky worktree cleanup on Reset",
not the top of your first paragraph. The title supplies the git branch and the launched
session's name (including a terminal home name on the terminal runtime), and later
task-title edits do not propagate to either. The card appears immediately under a title
taken from your first line and updates to the model's a beat later; the launch does not
wait on the model, so a dispatch starts under the first-line title and the model's rename
lands on the running session. If `claude` is
missing, logged out, or slow, that first-line title just stands - nothing breaks, and the
dispatch still goes.

Either way, the name is the *work*, not your request for it. The framing a dictated task
carries - "We should", "I want", "Can you", "Please" - and a leading "Implement" are
dropped from both tiers, so "Implement Herdr Multiplexer" is carded as "Herdr Multiplexer"
and "We should implement the Herdr multiplexer" as "The Herdr Multiplexer". An opening
greeting goes too when it is punctuated as one, so "Hey, could you please look at the flaky
worktree cleanup" is carded as "Look at the flaky worktree cleanup"; the comma is what
distinguishes a greeting from a word in the name, which is why "Hi-fidelity mockups" keeps
its "Hi". Since the card's title is what the branch and the terminal home are cut from, that
is the sixty-character budget and the branch name spent on what the task is rather than on
words every other card in the column also has. A title you type yourself is never rewritten.

These lists are not exhaustive, and framing they do not name is kept: an unpunctuated "hey can
you look at the parser" is still carded, branched and named in full. What gets dropped is the
framing named above, on both tiers.

The new session then shows up in the fleet like any other, with an **intent chip** for the
task it is running. A terminal-runtime session stays out of the way until you click
**Focus**; an Agent SDK session has no tab and offers **Continue in terminal** instead.
Choose **Add to backlog** instead of **Dispatch now** to shelve a task without launching
it yet. Chat is the exception: only **Dispatch now** is offered.

That chip states only what the session's own name does not. A dispatch names the session
after its task, so the title is usually already the heading above the chip and is not
repeated inside it; you see it there when the two differ, which is what an agent that has
finished one task and taken another looks like. The **kind** is drawn for every kind except
**ship** - `ship` is the default every dispatch, sweep, Recurring Mission and MCP call
takes, so a badge on every card said nothing, and no badge now means `ship`. A kind you
chose on purpose, including **scout**, **plan**, or **chat**, is worth reading, so it is drawn.

Which means the chip is often not drawn at all, and that is the point rather than an
omission: an ordinary running ship task on the session it named has nothing to add to the
name above it, and an empty tinted bar says less than no bar. It appears as soon as it is
carrying something - a chosen kind, a title the session's name does not hold, the
[recurring-mission](recurring-missions.md) origin mark, the merge outcome, or
a `dispatching…` or `failed` word - and it carries the task's status as its colour
whenever it is there.

The form leads with the brief: repo, then the task composer, with the crew row (Agent,
Kind, Model, Effort) beneath them and one shared hint in place of per-field boilerplate.
**Backlog details** - priority, labels, title, backlog autopilot, and dependencies - fold behind
a summary row that names what is set ("no priority · no labels · title summarized · autopilot
on · no dependencies"), so nothing the draft carries can hide; the fold opens automatically
when you edit a shelved task or the draft already holds one of them. Turn **Allow backlog
autopilot** off before **Add to backlog** to create the task disabled, where Foreman skips it
until you enable or manually launch it. **Dispatch now** still launches immediately.
Dependencies are chips
with a grouped **+ Add dependency** picker rather than a multi-select listbox, and an
unmet dependency raises an amber note beside them as well as renaming the primary button.
The **Single agent / Ensemble / Resident** toggle sits in the modal header, since it reshapes the
whole dialog. **Resident** replaces the brief with profile cards, an optional repository, optional
instructions for this run, a read-only summary of what the launch carries, and **Edit profile**;
see [Residents](residents.md#launching-a-resident). It is offered only on a new dispatch: editing a backlog task and the See the
work tour's dispatch preview show neither it nor the **Guided** switch, because neither form
can become another kind of dispatch. Chat calls the fold **Task details** and omits dependencies because they would
turn an immediate conversation into backlog work.

**Dependencies** can be selected from tasks already in the backlog and from active
sessions. They are durable scheduling constraints, not notes: if any selected dependency
is incomplete, **Dispatch now** becomes **Schedule after dependencies** and the new task is
forced into the backlog. Every task or standalone active session completes only when its
PR is observed **merged** - and for a task with
[several repositories attached](#attaching-more-than-one-repository), when *every*
repository it changed has; merely opening a PR does not release dependents (unless the
dependency [stacks](#stacked-dependencies), which lets it start but still does not complete
it), and an ordinary **Mark done** does not either. Leaving **Unblock dependents** unchecked keeps
that merge guard; it does not disable later recovery. Completed prerequisites with unresolved
edges are still checked for verified merges, including after a restart or session closure.
An unresolved dependency also retains its earlier work episode's branch when the task moves
on, so a PR first discovered on that historical branch can still release it. Branch discovery
searches PR candidates within that episode's recorded ownership window, so a newer PR on a
reused branch cannot hide the earlier one. A PR opened after completion can also qualify when
its source head exactly matches a branch commit retained while the episode was active. These
late-opened PRs stay in branch discovery until merged, so a force-push after discovery cannot
bypass the final head check. If a linked PR closes without merging, a confirmed closure
reopens discovery for a replacement under the same episode checks. The comparison uses the
PR's source head, which also supports squash merges. Without that retained match, an unknown historical end or a PR created after
completion stays unresolved; a later episode's merge does not release an edge pinned to
earlier unmerged work.
When the merge quorum is met, Mission Control saves the PR URL and satisfaction on each
unresolved edge without rewriting the operator's outcome or repeating completion cleanup.
For multi-repository work, each episode retains its repositories' change evidence before
cleanup clears checkout paths and baselines. An edge pinned to a retained episode waits for
that episode's full changed-repository quorum; another episode's partial delivery cannot
complete it. New edges use the current episode's evidence. Legacy edges without surviving
episode provenance retain task-wide recovery from verified merge evidence, never from a bare
done status or outcome text.
A dependency edge names the prerequisite's primary pull request, or a merged secondary
from the same episode when the primary was unchanged. Its release still requires the
prerequisite's full merge quorum. The explicit completion override is the exception:
use it only when the prerequisite's work is already in place (see [Resolve a stopped
dependency](#resolve-a-stopped-dependency)). Active sessions without observable hook
instrumentation are not eligible dependencies because Mission Control cannot distinguish
their next work episode from an earlier merged PR. The board and Sitrep name what a task is
waiting for, and neither manual launch, drag-to-assign, nor Foreman can start it early,
except through a [stacked dependency](#stacked-dependencies).
Reopen the backlog task to add or remove dependencies; cycles are refused. Recorded merge
completion remains visible even after the originating session disappears. A prerequisite
required by a retained exact plan input names that plan and revision in the editor and cannot
be removed while it is the pin's only matching prerequisite. Change the plan input and its
prerequisite together through the task API to replace the pair. The editor keeps the pin intact.
A rejected save leaves the draft open; if Dispatch now triggered the save, the error says that
dispatch was not attempted. A launch refusal after a successful save is reported separately.

#### Stacked dependencies

A same-repository task dependency can **stack**: the dependent starts as soon as its
prerequisite has an open, non-draft pull request and its agent has finished the episode,
instead of waiting for the merge. The chip of a same-repository task dependency that has not
merged yet carries a **Stack** / **After merge** toggle. A prerequisite that has already merged
(its task is finished, or its pull request merged) has nothing left to stack on, so its chip
has no toggle, and neither does a dependency on a session with no task or on a task in
another repository. Until you pick one the toggle shows the mode it inherits, marked *default*,
from **Settings → Shipping → Stacked pull requests** (which ships as *Stack on its branch*).
Changing the setting later moves every chip you never set. Set a chip, or the setting, to
*After merge* / *Wait for merge* to keep today's wait for that dependency or for all of them.

A stacked dependency releases only the dependent's **start**. The edge stays unsatisfied
until the prerequisite's pull request merges, so completion, **Mark done** and **Unblock
dependents** behave exactly as above. A released card and its editor both show *Stacked on #N*. In the editor,
**Dispatch now** saves edits and launches from the prerequisite branch. Changing the primary
repository, dependency set, or a dependency mode invalidates that release for the draft. A card whose
dependency stacks, because its chip is set to Stack or it inherits a Stack default, but that
cannot stack yet says why in place of *after X*. The usual reasons are two unmerged
prerequisites in one repository, a prerequisite in another repository, or a stack at the
depth cap. A stacked task is always **dispatched** into a fresh worktree cut from the
prerequisite pull request's current head, and opens its pull request against that branch;
drag-to-assign and Foreman never hand it to an existing agent. Session dependencies without
a task, plan publications and cross-repository dependencies always wait for merge. See
[Stacked pull requests](inspector-and-shipping.md#stacked-pull-requests) for how the stacked
pull request is reviewed and released to merge.

After it starts, a stacked task keeps itself current through the
[stack lifecycle](inspector-and-shipping.md#the-stack-lifecycle). When its prerequisite pushes
again, its session is asked to merge the prerequisite's branch in. When the prerequisite's pull
request **merges**, the daemon retargets the stacked pull request to the default branch and asks
the session to merge `origin/<default branch>` in and push, with no force-push. Once the
restack is verified, the pull request is reviewed against the default branch and merges
through the ordinary gates, so under YOLO mode a stack lands bottom-up under the conditions in
[when a stack lands by itself](inspector-and-shipping.md#the-stack-lifecycle).
The prompts go through Foreman; when it cannot send one, the merge queue says why and offers to
send it by hand. If the task's session is gone the prompt waits for **Resume**, which gives it an
owner again. If the prerequisite's pull
request closes without merging, or its task is cancelled or rescheduled, the stacked pull
request is held as *Stack broken* with an action that fixes it. If someone merges the stacked
pull request on GitHub into its prerequisite's branch instead of the default branch, nothing is
completed: the task stays open and its own dependents stay blocked. When that merge came after the
prerequisite's pull request had already merged, the session is asked to carry the work onto the
default branch in a new pull request, whose merge completes it. When the prerequisite was still
open, no prompt is sent, and the operator confirms whether the work reached the default branch. See
[a merge into the parent's branch](inspector-and-shipping.md#a-merge-into-the-parents-branch).
Flipping the dependency to
*After merge* after the task started changes nothing for it.

Closing the dispatch form (<kbd>Esc</kbd>, a backdrop click, **Cancel**, or the ✕) **keeps
what you've typed** - reopen and a half-written task is still there, so you can leave the
form mid-thought without losing it. The draft is cleared only once the task is actually
dispatched or queued, or when you hit **Clear** to start a fresh one - either way the form
comes back seeded with that repo, not blank. A submit that fails leaves the form open with
your fields intact so you can retry.

A backdrop click closes the form only when both the press and release happen outside it.
Selecting text inside the form and releasing the mouse outside keeps the form open. See
[Overlays and shortcuts](agent-guides/change-contracts.md#overlays-and-shortcuts) for the
shared backdrop rule.

The form also reports what **your machine** would hand the agent. A dispatched session
inherits your `~/.claude`, so a third-party plugin whose own setup is unfinished becomes the
dispatched agent's problem - and an unattended one has nobody to ask. Where Mission Control can
see that cheaply, the form says so in an amber note above the buttons, naming the consequence,
the command that fixes it, and the file it read. These notes **never block a dispatch**: unlike
an unmet dependency or an unavailable after-work Workflow, this is a fact about your machine you
may knowingly accept. They are read fresh on every open, so fixing the thing removes the note
without a restart, and a machine with nothing to report shows nothing at all. Today one check
ships, for the UpstartClaw core plugin - see
[Running Mission Control at Upstart](upstart.md#running-mission-control-at-upstart).

### A task's repo is the repo, not the worktree

Every path that files a task - the dispatch form, the MCP
[`create_task`](sessions.md#review-channel-mcp) tool, an edit to a shelved task, a [task
source](#task-sources-pulling-work-into-the-backlog) sweep - resolves what you give it to
the **main checkout**. A linked worktree resolves to the repo that owns it, so an agent
calling `create_task` from `$MISSION_HOME/worktree-pools/<pool>/<slot>` files against the main
checkout that owns it.

For MCP creation, that current-repository path remains the default. An explicit primary or
attachment is an address, not an authorization grant: Mission Control verifies that every target is
a reachable local Git main checkout and echoes the canonical paths it stores. It does not clone a
remote, probe a push, cache a collaborator role, or infer repository-host permission. A later push
or pull-request attempt is where the configured Git credentials and repository host accept or refuse
the write.

That walk-back is what makes the rest of the app agree with itself. A task's repo is what
[Foreman's allowlist](foreman.md#foreman-auto-responder) is asked about before autopilot will
schedule it, and the allowlist names repos you chose - never a pooled tree, which no
operator has ever seen the path of. Store the worktree and the item is in no trusted repo,
so it is passed over on every tick, silently and forever, while the popover's ready count
(which ignores the allowlist by design) still counts it. A pooled tree is also *reclaimed*
and handed to the next agent, so the row would outlive the directory it named.

A root that **cannot** be walked back to a main checkout - a `.git` that points somewhere
with no owning repo, like a submodule or a relocated git dir - is refused rather than
written and never scheduled. HTTP task creation and edits return `400 not a repo's main
checkout` naming the path; task-source sweeps report the same refusal in their result.

### Hand a shelved task to an agent that's already running

On the [Board](ui.md#layout-console-or-board-in-settings), **drag a backlog card onto an idle
agent with live hook instrumentation** in the same repo and it starts there instead of in
a new worktree. It is the same drag that [reorders the column](#the-backlog-order-is-the-one-you-set);
the drop target decides which one you get, so a card released over a tile is handed over
and a card released between two cards is moved. A passively confirmed Codex session can appear in the Idle column without
lighting up as a drop target: the rollout proves its displayed state, but not that the
reset and prompt handover can be observed safely. The task owns no checkout of its own -
the agent keeps the one it had - which is exactly why cancelling it later never runs
`git worktree remove` over a directory the harness didn't create.

**The drop resets that agent's checkout first**, the same reset the card's **reset**
control runs: `git reset --hard` onto origin's default branch, `git clean -fd`, release
the branch, and clear the context (`/clear` for Claude Code and Codex, `/new` for Pi; an
agent that declares no clear command has its context left alone rather than being sent a
command it does not speak). Without it the next task inherits the last one's branch and
context, putting two unrelated tasks in one PR.

The reset checkout then gets the new task's own starting branch, as a dispatched one does. A main
checkout that was already on its default branch stays there.

So the drop **asks first whenever there's something to lose**: a dialog naming the agent's
queued work items, the branch being released, and the context being cleared, and nothing
happens until you confirm it. An agent with nothing to lose - no work queue, and a checkout
that is detached or on an unused [starting branch](worktrees-and-checks.md#the-starting-branch) -
takes the task in one gesture, with no dialog. What the dialog lists is what the daemon saw when it refused, not a second
look, so it can't disagree with what the confirmation then does.

**Committed work is never the thing you're asked about.** If the checkout holds anything
that isn't recoverable from origin - uncommitted files, untracked files, or commits no
`origin/*` ref has - the assign is **refused outright** and the task stays in the backlog
with a line saying what's in the way. Work that's been pushed doesn't block it: a branch
whose commits are on origin under its own ref can be fetched back by name, so an agent
that shipped is still a drop target (which is what a squash-merged PR needs, since the
landed commit has a different SHA and never appears on `origin/main`).

**The agent is renamed after the task it takes**, the way a dispatched one is named when
its session is cut - so a recycled agent's card is titled by its work rather than by
the pooled worktree it was handed out as, or by the task it finished ten minutes ago. The
name is cut to the rules of the backend *this* session lives in, which is not necessarily
the one a fresh dispatch would land on, and an Agent SDK session is renamed the same way it
is from the card - by writing its own durable name. This happens after the task has been
typed, and never fails the assign: if the session can't be renamed (nowhere to put a name, or
the name is already spoken for) the old name simply stands. It applies to [the backlog
autopilot's](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) assignments too, which
is where a stale name is most confusing - nobody watched that handover happen.

### Work units

Every task has a [work unit](work-units.md) id, `workUnitId`, except a resident run's. A plan
task and the phase tasks its session files through MCP `create_task` share one. Which other
tasks share a work unit and which get their own is set out in
[Which tasks share one](work-units.md#which-tasks-share-one). A task shelved before work units
existed gets its id when it is next dispatched or assigned. `list_tasks` can list the tasks of
one work unit.

### One agent, one task at a time - but not one task per agent

**An agent runs tasks one after another, for as long as it's alive.** Finish one, take the
next: that's what recycling an agent means, and it's why the drop resets the checkout first.
What it never does is run two at once - the daemon refuses a drop onto an agent that already
has a task executing, saying which one, and the
[backlog autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) won't offer such an agent
work either. So an agent becomes available for its next task the moment its current one is
recorded finished, which for shipped work is when [its pull request
merges](inspector-and-shipping.md#when-a-tasks-pull-request-merges) - not when you get round to clicking anything.
Whether that agent is then *closed* is a separate preference (**Settings → Shipping**); by
default it stays, ready for the next drop.

**An agent stays in the work unit it was started for.** An agent started with a
[work unit](work-units.md#the-launch-environment) has `WORK_UNIT_ID` in its environment for as
long as it runs, and a drop starts no process, so its MCP calls would tag the next task with the
first one's work unit. The daemon therefore refuses a drop onto an agent that was started for
another work unit - "that agent was started for other work, so its MCP calls would be
attributed to that work" - and the backlog autopilot does not offer it that task; the task can still be
dispatched to a new agent. An agent started for the task's own work unit takes it, which is how
a plan's phase tasks can follow one another on one agent. An agent started with none takes any
task, and that task emits no work unit until the agent's next start. The rule reads only what
the agent was started with.

**Each task keeps its own record.** The card shows the task the agent is executing, or the
one it most recently finished until it takes another; the previous task keeps its own
outcome, its own pull request and its own row. That's what makes a day's work on one agent
readable afterwards rather than a single row overwritten four times.

### Edit a shelved task

For agents creating, editing, or deleting tasks, see the
[MCP tool reference](sessions.md#review-channel-mcp).

**Click a backlog task and it opens back up in the form that wrote it** - on the
[Board](ui.md#layout-console-or-board-in-settings)'s backlog column, by its name in the
[Roundup](attention-and-alerts.md#roundup) panel, or by its title in the Line's
[Backlog drawer](ui.md#the-stage-drawers). Every field is editable, including its dependencies and more
screenshots dropped onto it. Put **Model** or **Effort** back on its named **Default - …**
choice to un-pin it, so the task follows the corresponding harness default when it finally
launches. **Save** keeps it in the backlog;
**Dispatch now** saves and launches it in one go, so a task you shelved half-written can be
finished and sent without a second trip. **Revert** puts back the version the daemon still
holds, and closing the form keeps your edits the same way a half-written dispatch is kept.
**Delete** throws the task away from the same footer, so deciding against a task while you
are reading it does not send you to [Sitrep](attention-and-alerts.md#roundup) to find the
same row again; the card leaves every surface at once. It appears only when you are editing
a shelved task, since a new dispatch has no row behind it to delete, and a removal the
daemon refuses (a task that is running, or one whose worktree will not reclaim) leaves the
form open with the reason in it.
Clear the **Title** and it's derived afresh from the task text as you've now written it.

Above the fields, the form also says where this task stands in relation to the world outside
Mission Control: the issue it was [swept in from](#task-sources-pulling-work-into-the-backlog)
if it came from a task source, or - for a task you wrote here - the one action that files it
upstream as a [GitHub issue](#push-a-task-to-github).

**A save writes only the fields you changed**, so it can't undo work you didn't touch: set a
priority on the card while this form sits open on the same task and your save carries the
title alone, leaving the priority where the card put it. And a kept edit is only kept while
the task itself stands still - if the row changed while the form was closed, reopening it
shows the task as it now reads rather than a picture of how it used to. A task whose **repo
has since gone** - a reclaimed worktree, a project moved - stays editable too; only a repo
you actually change is checked against the [task-root rules above](#a-tasks-repo-is-the-repo-not-the-worktree).

Only *shelved* work can be rewritten. Once a task is dispatched its title has already
supplied the name of a git branch and launched session, so the daemon refuses the edit
rather than let the card drift from what is running - and a task that starts while you
have it open takes the form with it.

Every dispatched task is a durable record (repo, intent, kind, worktree, branch, outcome)
persisted in SQLite, so the backlog and a running agent's intent survive a daemon restart.
Set `MISSION_CLAUDE_BIN` / `MISSION_CODEX_BIN` if the agent CLI isn't on the daemon's PATH.

A dispatch can stop between being accepted and provisioning its first worktree, either because
its Git base freeze or all-or-nothing worktree provisioning failed live, or because the daemon
restarted in that window. When the task has no worktree, provider, terminal home, terminal
resource, or session, and every attached repository has neither a worktree nor a provider,
Mission Control knows no agent could have launched: every worktree is recorded before either
runtime starts. For a backlog-capable task kind, that narrow state returns to the backlog with
the exact live failure or restart explanation on its card and a normal launch control. A failed
remote-default fetch, including broken Git or SSH authentication to `origin`, is therefore fixed
and retried from the Board instead of disappearing into terminal history. Its next launch starts
with a new dispatch timestamp. While the card carries that error, it is excluded from Foreman's
ready list and is not marked `next up`, so unattended scheduling cannot retry a persistent Git or
SSH failure in a loop. A manual launch clears the error as the new dispatch starts. A task that
cannot appear in Backlog, such as a chat no Recurring Mission filed, remains failed even in this
resource-free state. Deterministic
launch refusals outside that resource phase also remain failed, and once any launch resource
exists recovery keeps the conservative behavior below instead of assuming whether an agent or
checkout survived.

Live dispatch failures also write a single-line `dispatch_failed` JSON record to the daemon
log, prefixed with `[dispatch]`. It includes an ISO timestamp, task ID, dispatch phase,
repository path, and error text. A remote-default base-freeze failure includes the last Git
command as an argv array, measured elapsed milliseconds, timeout budget, exit code or signal,
and timeout, unknown-outcome, and output-overflow flags. A killed child has a null exit code
rather than the executor's synthetic exit 1. If an attached repository fails, the record names
that repository. These local diagnostics do not require telemetry to be enabled.

If the default branch advances between a successful fetch and the remote HEAD check,
dispatch fetches and checks that repository again, up to two more times. It proceeds only
when the advertised commit matches the fetched branch. After three mismatches, the card
shows the last pair of commit IDs. Nothing was provisioned. Once the branch settles,
select **launch new agent** on the Backlog card to retry.

Each fetch still has a 30-second limit and its own bounded retry for a concurrent
remote-tracking ref update. Timeouts, signals, and ordinary remote refusals stop immediately.

### Hibernated tasks wait at the top of the backlog

A task whose agent you [hibernated](sessions.md#hibernate-a-task-and-resume-it-later) leaves the
board and waits in a **Hibernated** section above the queued cards, in the Board's Backlog column
and in the Line's **Backlog** drawer. Each row offers **Resume** (or **Retry**), **Mark done**
and **Cancel task**. Closing without resuming keeps the conversation record and leaves checkout
cleanup to you. These rows are not queued work:
they are never ordered, selected, or taken by the backlog autopilot. The column's count includes
them, and both the fleet filter and the backlog's own search narrow them like any card.

### Search and filter the backlog

The Board's Backlog column and the Line's **Backlog** drawer both carry a search button and a
**Filter** menu in their header.

- **Search** opens a field that matches every word or quoted phrase you type against a task's
  title, task text, labels, and repository name (plus branch, blocker, and resume-failure details
  on hibernated tasks), ignoring case. Unquoted words match independently across any field; wrap
  words in double quotes (for example `"auth refresh"`) to require that exact phrase within a
  single field, and combine quoted phrases with unquoted keywords in the same query. Both queued
  and hibernated tasks are narrowed by the search, and matching words and phrases are highlighted
  in each title.
  A task whose title lacks a word or phrase the search found in its task text shows that text
  around the match, under **Task text**. A match in another field, such as a label past the card's
  third, shows no excerpt. In the Line's drawer the excerpt takes the place of the kind, agent and
  age line on queued rows.
  `Esc` in the field, or the search button again, clears the search and hides the field.
- **Filter** opens a menu with two groups. **Dependencies** offers **Ready to start** (no unmet
  dependency) and **Blocked** (at least one). **Autopilot** offers **Autopilot on** and
  **Autopilot off**, read from each task's own [autopilot switch](#hold-a-backlog-item-back).
  Values in one group widen the view, the two groups narrow each other, and each row's count is
  how many queued tasks it would show with the search and the other group applied. **Ready to start**
  with **Autopilot on** is the list autopilot schedules from; selecting either group hides
  hibernated tasks because those facets apply only to queued items.

While anything is filtered, the header count reads `3 of 23`, each active filter shows as a chip
you can click to remove, and a line says how many tasks are hidden with a **Clear** link. The
filter only hides tasks: the order, the **next up** mark, and what autopilot takes next do not
change. Reordering, selecting, and `Cmd`-`A` act on the cards you can see. Search and filters
reset when the dashboard reloads.

### Edit or delete several shelved tasks at once

On the [Board](ui.md#layout-console-or-board-in-settings)'s Backlog column, **select several
cards and change them together**:

- **`Cmd`-click** (or **`Ctrl`-click**) a card to add it to the selection or take it out.
- **`Shift`-click** a card to select every card between it and the last one you clicked, in
  the column's order.
- **Drag from empty column space** to draw a selection box. Every card it touches joins the
  selection. The box starts from the gaps between cards, the column's side margin, or the space
  under the last card; a drag that starts on a card still reorders or assigns that card.
- Each card has a checkbox in its corner. It shows on hover and on focus, and on every card
  once anything is selected. Tab to it and press `Space` to select without a mouse.
- `Esc` inside the column, **Clear**, or a click on empty column space clears the selection,
  and `Cmd`-`A` (or `Ctrl`-`A`) inside the column selects every card. A plain click still
  opens the one card you clicked, selection or not.

While anything is selected, a bar under the column offers **Edit N tasks…** and **Delete…**.

**Edit N tasks…** opens a dialog over the fixed-choice fields: priority, labels, autopilot,
kind, agent, model, effort, After work, and dependencies. Every field starts on **Leave as
is**, and the text beside it says what the selected tasks hold now (`all High`, or
`Medium ×2, unset ×1`), so a change never lands on a value you didn't know was there. Only the
fields you change are written. Labels and dependencies are added and removed, never replaced:
type a label to add it to every task, click an existing label to remove it from every task that
has it, and a task's other labels stay. The same goes for prerequisites, and a task in the
selection can't be made a prerequisite of the selection. Model and effort offer specific
choices only when every selected task will run the same agent, because a model id means nothing
to a different harness. With mixed agents you can still put them back on the harness default,
or set **Agent** first. Title, task text, and repositories stay one task at a time.

**Apply** writes the change to every selected task or to none. If any task refuses, for example
because it left the backlog while the dialog was open or its agent can't run the chosen effort,
nothing changes and the dialog says which task stopped it.

**Delete…** asks once, in the bar, and then removes the selected tasks. Every task is checked
before any is removed, so a selection that includes a task that has left the backlog deletes
nothing. A task that still fails to go after that check is reported, and the rest are removed.

### When a dispatch does not start

Every dispatch shows a placeholder at the top of **Working** until its session exists: a launch
from Dispatch, a Backlog task dispatched by you or by Foreman's autopilot, and a resident
profile's Launch. A task filed by a recurring mission or by an MCP `create_task` waits in the
Backlog first and gets its placeholder when it is dispatched from there. When the dispatch
fails first, the failure is drawn where it happened instead of disappearing:

- **Failed with no session** (any kind that cannot return to the Backlog, such as a chat or a
  resident, and any failure after provisioning): the placeholder becomes a red **Did not
  start** tile in the same place, on the Board and in the Console rail. It names the phase it
  stopped in and prints the whole reason. Attempts of the same work that failed for the same
  reason share one tile with an attempt count, so six launches of one resident read as one
  problem.
- **Back in Backlog** (a Backlog kind whose base or worktree step failed before anything was
  provisioned): the task's Backlog card says **Did not start, back in Backlog** beside the
  reason it already prints.
- **Failed with its session kept** (a late failure, such as a first prompt that was not
  delivered, where the dispatcher kept the agent and its worktree): the session's own card
  says why. When the task was not yet bound to that session there is no card to carry it, so
  it is drawn as a tile marked **Launch failed, session kept**. A kept failure never offers
  Retry, because retrying re-files the task and reclaims the worktree its agent may be using.
  It offers **Open** only when the task is bound to the kept session; an unbound one has no
  session to open from here and offers just **Report bug** and **Dismiss**. Find the kept agent
  through its terminal or Agent SDK session, or cancel the task, as its reason says.

Every open failure always has exactly one place on screen. The Console layout has no Backlog
column and its rows carry no notices, so there a failure that went back to the Backlog or kept
its session is a row in the rail, beside the ones that never started. On the Board, a returned
or kept failure whose card is hidden - a folded Backlog column, a fleet filter - is drawn as a
tile instead.

Each one offers the way back in for its kind - **Retry**, for a launch that kept nothing,
dispatches a Backlog kind, or a chat a Recurring Mission filed, again as the same task and files any other chat again as a new one; a resident offers **Launch again** and
**Open profile**; a kept failure bound to its session offers **Open** - plus **Dismiss** on every
failure, and **Report bug** on every failure except a report session's own (see below). The
top bar counts open failures as **N did not start**, and a toast appears the moment one
happens; it goes away as soon as its failure is dismissed or answered. With the
`inbox-launch-failures` flag on (the default), each open failure is also a row in the attention inbox that
says what Mission Control will do next, and **N did not start** opens the inbox on it (see
[Did not start](attention-and-alerts.md#did-not-start)). Dismissing answers the
failure without erasing it: the task keeps its reason. A failure also clears itself when the
same work later starts - for a resident, a launch of the same profile, whatever it is named now
and however many other profiles share its name; for anything else, the same kind, repository
and title.

**Report bug** asks first, then starts a Claude chat session named
`Report: <title> did not start` in the repository you choose (the failed task's own by
default). The daemon writes that session's brief from the failed task: its kind, agent, the
phase it stopped in, the reason, and every attempt that failed the same way. The session
reads the daemon log around those attempts and drafts a bug with
[`report_product_issue`](sessions.md#review-channel-mcp), leaving out intents, profile
instructions, paths, repository names, MCP URLs and secrets because the issue is public.
Nothing is filed until you review the exact text and press **Submit public issue**. A report
session is marked as one on its own task, so if it fails to start itself it never offers a
Report bug of its own - even after the failure it was reporting has been retried. While a
report session for that failure is running, the button reads **Open report session** instead
of starting another.

Only a launch failure carries this state. The dispatcher records it at the moment the
dispatch fails, in `tasks.launch_failure`; a session that ran and was later lost to a restart
or an exit is described in the next section and is never drawn as **Did not start**. Failures
recorded before this existed are not shown.

An agent setup task asks more at every launch: whether another setup task for its repository is
open, whether an earlier setup run's pull request is still open on GitHub, and whether its setup
skill is still enabled. See [The setup task](repo-setup.md#the-setup-task).

### When a task's agent goes away

Kill a session with <kbd>k</kbd>, close its terminal, or let the agent exit by itself, and
the task it was running **settles as soon as the session is evicted** - roughly eight
seconds, the linger that stops one hiccuping `ps` sweep from burying a live agent. It reads
according to the [merged-PR rule](inspector-and-shipping.md#when-a-tasks-pull-request-merges); without a recorded
merge, it reads `failed`, with `the agent's session ended with no outcome recorded`. Either
way, it drops out of every count that means "executing".

An unrequested exit retains the worktree, branch and terminal ownership. An accepted **Kill**
also requests a conditional return: after the session has gone, every attached checkout must
be clean, published to origin, unoccupied, and still owned by that task. Unsafe or unknown
checks preserve the resources, including local work. The task's failed outcome remains even
when safe return succeeds. **Reset** retains its checkout; Reset followed by Kill can qualify
for safe return after the task/session binding has been cleared.

**Complete / Mark done** is final: it saves required archives, closes the owned session, and
resets and returns task-owned worktrees, discarding residual local changes. Initial agent
handoff to a workflow keeps those resources until final completion. **Clean up** remains the
explicit way to discard a retained checkout. A task assigned to an existing agent without
an owned worktree has no task checkout to collect.

That reprieve is not indefinite. A terminal task's checkouts are removed automatically once the
[retention window](configuration.md#task-worktree-retention), **7 days** by default, passes
**without a Git-visible change** in any of them - see
[task worktree retention](worktrees-and-checks.md#task-worktree-retention). Local files and
unpublished commits hold an ordinary checkout rather than being deleted. A native pool slot's
local work and an orphaned checkout's local-only files are archived before the return, and a
slot's unpublished commits stay on their branch. Any change to a tree resets the clock for the
whole task. **Clean up** works exactly as before throughout the window, and when
the automatic cleanup succeeds the row's cleanup control simply disappears from every open
dashboard. If a due cleanup cannot finish - a provider refuses, a process still holds the
tree, a checkout cannot be read - the resources stay recorded, the row says the cleanup is
retrying, and it retries with backoff. That note never replaces the task's own outcome or
failure reason.

With no recorded merge, `failed` is the honest reading rather than a flattering one: an
agent that finished and exited looks exactly like one that crashed, and the only thing
actually observed is that the session went away without an outcome being recorded. Mark a
task done *before* the agent goes, and that outcome stands - an outcome you recorded is
never rewritten. A `failed` or `cancelled` row is not the last word, though: if its pull
request is later observed to merge, it is
[upgraded to done](inspector-and-shipping.md#a-merge-that-lands-when-nobody-is-watching).

The same reconciliation runs against the first process sweep after a restart, which is what
catches a task whose agent died while the daemon was down. A restart settles that task and
keeps every checkout it holds - it does not free one on the spot, because a reboot is not
evidence that anybody is finished with the work in a tree. The retention clock a checkout
already had survives the settlement rather than restarting, so a daemon restarted every day
cannot postpone cleanup forever.

Before sending a command to a terminal backend, the daemon records the launch receipt on the task.
If it restarts while waiting for a reply or after a timeout, it uses that receipt to check the
wrapper's start and exit records. A confirmed inactive terminal is shown as ended. Its checkouts
keep their existing retention deadline, and retry stays blocked while any checkout is retained.
An unverifiable launch keeps its uncertain status.

### Send a dispatched task back to the backlog

When a dispatched task should run *later* rather than now, press **backlog** (<kbd>b</kbd>)
in its session detail's footer. A confirm names the one cost, then the task goes back into
the Backlog column at the [position it had](#the-backlog-order-is-the-one-you-set) before it
was dispatched: with **Allow backlog autopilot** turned off and no outcome, error or
pull-request link (`POST /api/tasks/:id/requeue`). It stays parked until you dispatch it
manually or turn its autopilot permission back on, even when Foreman's backlog autopilot
is enabled.

On the way back the task is cancelled: the agent Mission Control launched for it is stopped,
any scout report is archived, and its checkout is removed so the next attempt starts from a
fresh one. **Uncommitted and unpushed work in that checkout is deleted**, which is the
difference from Kill: Kill keeps the tree and settles the task `failed`. An agent you
[handed the task to](#hand-a-shelved-task-to-an-agent-thats-already-running) is yours, so
it keeps running; only the task leaves it.

The control is disabled, with the reason in its tooltip, on a session with no task, a done
task, any chat task, and a Pipeline commission, which has a lifecycle of its own and is
restarted by filing a new Pipeline task. A chat's session is a conversation, so it is never
sent back from there - that holds for a chat a Recurring Mission filed, too. A mission-filed
chat returns to its Backlog card on its own when its launch fails while freezing its base or
cutting its worktree, before anything was provisioned, the way other backlog work does. A
refusal before that phase leaves it failed instead. When a failed launch kept no session,
**Retry** dispatches that same chat again; one that kept its session offers **Open**, not
Retry. Its mission's next run files a new chat rather than returning this one.

A task that has already stopped - `cancelled` or `failed`, including one whose agent you
killed - no longer has a session to press this from. It is re-filed from its own row in
[Sitrep](attention-and-alerts.md#roundup)'s **Recent outcomes** instead: **Reschedule** asks
for a confirming click, removes any checkout the task still holds, and puts it back at its
old position, whether or not anything depends on it.

### Hold a backlog item back

Every backlog row carries an **on/off switch**: turn it off and the
[backlog autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) will not schedule that
item - not into a fresh worktree, not onto an idle agent. It's on the board's backlog card
next to the priority picker, on the same row in [Sitrep](attention-and-alerts.md#roundup), and on every row of the
Line's [Backlog drawer](ui.md#the-stage-drawers); all three draw the same control, so you can park
an item from wherever you happen to be reading the list.

**It's a hold on the machine, not on you.** **launch new agent** and dragging the card
onto an idle agent both still start a parked item; the button reads **launch anyway**, the
way it does on an item Foreman thinks is waiting its turn. Blocking a button you pressed
yourself to protect a background scheduler is the worse surprise, and it's the same call
`Max agents` makes.

That works because the switch is enforced in **two** places, and only one of them can be
opted out of. Foreman's scheduling paths never reach a parked item: both use the same ready
list, so neither the fresh-worktree launch nor the assign-onto-an-idle-agent shortcut can
see one. The daemon then refuses `POST /api/tasks/:id/dispatch` and `/assign` for a parked
item **unless the request explicitly claims an override** - which the dashboard's own
buttons do, and Foreman never does.

`run_task` is the operator door for free text: it previews, then starts a task through the same planner as the command line. See [the `run_task` MCP tool](headless-mode.md#the-run_task-mcp-tool).

An agent calling Mission MCP's `dispatch_task` can also explicitly set `overrideDisabled: true`
to launch a parked task. Chat pre-approves this tool, including that option: the disabled switch
is an autopilot hold, not a human approval or permission boundary against the calling agent.
Dependencies, workflow readiness, and the remaining launch checks still apply. The operator's
launch hold is different: while Pause all holds launches or a priority session runs, an agent's
`dispatch_task` is refused, and the tool offers no override for it. Nor does any other route:
the daemon honours the override only on the operator's own request, never on one carrying the
daemon token, so an agent calling the dashboard's dispatch or assign route directly is held too. See
[Pause and resume a session](sessions.md#pause-and-resume-a-session).

The refusing default is the point. The Foreman worker is a separate process you start by
hand, so it can outlive a daemon restart; one that predates this feature sends no override
and is stopped, without the daemon having to work out who it is talking to. An external
script or `curl` is refused the same way until it opts in, which is the right default for a
flag whose whole job is to stop unattended launches.

A parked card dims, says `autopilot will skip this`, and drops out of the
autopilot's `ready` count into its own `disabled` one in the Foreman popover - so an
autopilot with nothing to do can say *why* it has nothing to do rather than looking broken.
The Sitrep digest marks the row too (`- "On hold" (ship, disabled) - /repo`).

**Anything that depends on a parked item says so.** A disabled prerequisite reads as
`X is disabled` rather than `after X`, because it will never clear on its own - the same
distinction a cancelled or failed dependency gets, and both now carry their own one-click
fix instead of an investigation (see [Resolve a stopped
dependency](#resolve-a-stopped-dependency)).

**A parked item still takes part in the dependency read**, and keeps its place in the
400-item budget. Leaving it out looks like a saving and quietly breaks the paragraph
above: the planner drops any edge whose target it wasn't shown, so a parked
prerequisite's inferred dependencies would vanish on the next read and everything behind
it would go ready. Holding an item costs one plan entry it won't use, which is much the
cheaper of the two.

Like the rest of the launch configuration, the switch can only be changed while the task
is *in* the backlog; there's nothing left to schedule once it has started.

### Resolve missing repository trust for autopilot

An enabled backlog task can be ready in every other respect and still be outside Foreman's
unattended authority. While Foreman is enabled, **Live**, running, and has backlog autopilot
on, such a task uses the amber inline notification position on the Board's backlog card, its
row in [Sitrep](attention-and-alerts.md#roundup), and its row in the Line's
[Backlog drawer](ui.md#the-stage-drawers). The notice names only the primary or attached
repositories that Foreman's allowlist does not cover. Canonical paths remain available to
assistive technology when duplicate directory names need disambiguation.

This derived trust posture is ordinary inline content, not a live-region update: Foreman's
poll can change several rows together, and announcing every affected row would create noise.
Only the persisted launch-error recovery message retains the notification position's
`role="status"`; **Manage trust** stays outside any live region.

**Every repository needs to be covered.** A multi-repo task stays withheld until its primary
and every attached repository are covered by the allowlist. A repository's own grant covers it,
and so does a [trusted folder](configuration.md#trusted-folders) that holds it. A new install
usually trusts its existing default indexed directories, so a task in a repository under `~/code`
is not withheld there once `~/code` is trusted. That holds only when the folder was seeded or you
trusted it yourself: no folder is seeded when `MISSION_WORKSPACE_DIRS` sets the index, when a
first-run flag seed switches Trusted folders off, or for a default the trusted-folder checks
refuse (see [the defaults](configuration.md#defaults-on-a-new-install-and-on-an-upgrade)). A task waiting on a prerequisite
still shows the trust warning beside `after X`, because finishing that prerequisite cannot
grant repository access. A parked task keeps `autopilot will skip this`, and a backlog task
carrying a launch error keeps its retry reason; those more specific task-local explanations
take precedence. Foreman being off, not Live, not running, or having autopilot off is a
queue-level condition explained by Foreman's controls rather than repeated on every task.

The notice changes no launch policy. **Manual launch still works**, using the same existing
button or task editor path, and the notice itself grants nothing. **Manage trust** closes the
open backlog surface and deep-links to **Settings → Trust**, the full editor for repository
grants, where every grant can be reviewed, changed or removed. Once every missing Foreman cell is
granted, the normal config update removes all affected notices without a page reload. With
[Trusted folders](configuration.md#trusted-folders) on (the default), two shortcuts grant trust
without leaving the surface you are on: when you dispatch a task that autopilot would hold for
this reason, the Dispatch form's [trust card](configuration.md#fixing-trust-from-dispatch) offers
**Trust ~/x (N repositories)** and **Trust only this repository** in place before you file it,
and an upgraded install's one-time Setup card offers its default folders. Both write the same
allowlist entries Trust shows, and Trust is where they are changed or removed later.

### Resolve a stopped dependency

A dependency is satisfied when it reaches `done`, or when it leaves the task list
entirely. A **cancelled or failed** prerequisite is neither: it will never finish on its
own, so everything declared or planned to wait on it sits in the backlog forever - the
state the [backlog autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) reports as
`blocked` with nothing in `ready`. It is a common way to arrive at a backlog that looks
full and schedules nothing: a prerequisite whose work merged under another PR, and whose
task row was then cancelled rather than marked done, strands every phase behind it.

So a dependent card carries a **warning button** (the danger-tone triangle) whenever a
stopped task is blocking it - **directly, or anywhere up its still-backlogged chain**.
The chain part matters: the card that *declared* the dead edge is not always the one you
are looking at, and a phase three links downstream is just as stuck without knowing why.
The walk stops at a prerequisite that already launched, because its earlier dependencies
no longer gate downstream work. The warning follows the blocked downstream on the board's
backlog card, on the same row in [Sitrep](attention-and-alerts.md#roundup), and on the Line's
[Backlog drawer](ui.md#the-stage-drawers) row, so the fix is reachable from wherever you are
reading the list.

Opening it names the stopped prerequisite and offers two ways out:

- **Reschedule** puts that task back into the backlog to run again
  (`POST /api/tasks/:id/reschedule`) - the "it still needs doing" answer. Only a
  `cancelled` or `failed` task is eligible; the row is reset to a clean, re-enabled backlog
  item (any leftover worktree reclaimed first, as `Clean up` does) so the relaunch is not
  poisoned by a stale outcome or a dead branch. The dependent's block becomes an ordinary
  `after X` wait that clears when the rescheduled work lands.
- **Mark done** records the prerequisite as complete with `satisfyDependents` set
  (`POST /api/tasks/:id/complete`) - the "its work already landed" answer, for the merged-
  under-another-PR case above. It releases the dependents immediately, and is the same
  operator override of the merge gate that [Mark done](#when-a-tasks-agent-goes-away)
  offers elsewhere.

Either action targets the *dead* task, so resolving it once frees every dependent behind
it, not just the card you clicked from.

A dependency can also be an **item in an external tracker** that a [task
source](#blocking-links-become-dependencies) recovered from a blocking link. It is satisfied
when the item closes as completed. Closed as **not planned** (on GitHub, a duplicate counts as
not planned too), it is stopped in exactly the sense above, and the same warning button names
it with its tracker id and a link to it. Mission Control cannot reschedule or complete
somebody else's issue, so its way out is **Remove dependency**, which drops that edge from the
task that holds it - possibly a task up the chain rather than the card you clicked from.

### The backlog order is the one you set

The backlog has **one order, and it is yours.** Foreman takes the highest ready item in
the order you arranged - not the oldest, not the highest-priority, and not an order a
model picked.

**Drag a card up or down the column and it stays where you drop it.** A thin line shows
where it will land, and the card is dimmed while it is in the air. This is the same drag
that [hands a card to an idle agent](#hand-a-shelved-task-to-an-agent-thats-already-running)
- there is no handle, no modifier and no mode, and *where you drop it* is the only thing
that decides which of the two happens: a gap in the Backlog column reorders, an agent tile
hands it over. Dropping a card back where it already was does nothing at all. A multi-repo
task can be reordered like any other, even though no agent tile will accept it - those are
dispatch-only, and that is about assigning them, not about where they sit in the queue.

Every card in the board's Backlog column also carries four controls: **top**, **up**, **down**
and **bottom**. They are ordinary buttons, so Tab reaches them and Enter presses them, and
each one names the task it moves (`Move "Fix the flaky test" to top`). The card moves when
the daemon says it moved - nothing is drawn optimistically - and a refusal is shown rather
than swallowed: a card that dispatched between the click and the request answers `409` and
says so.

Focus stays where you put it. Pressing **up** on the second card lands it at the top, which
disables the very button you pressed, so focus moves to **down** - the opposite move, still
live, still on the same card. Where the button you pressed is still live, focus simply stays
on it, and a card can be walked down the column by pressing the same key over and over.

Three rules follow from "the order is yours", and all three are deliberate:

- **Work that files itself arrives at the bottom.** A [task source](#task-sources-pulling-work-into-the-backlog)
  sweep, a [recurring mission](recurring-missions.md), a retro follow-up, an ensemble
  member, an agent's own `create_task` - none of them gets to jump the queue you arranged.
- **Dependencies still gate everything.** Moving a blocked item to the top makes it the
  first thing to run *when it unblocks*, and not one moment before. Nothing about
  [declared dependencies](#resolve-a-stopped-dependency) or `launch anyway` changes.
- **A task that comes back keeps its place.** Rescheduling a cancelled or failed task, or a
  dispatch that live handling or restart recovery returned before it provisioned anything,
  puts the card back where it was rather than at the bottom of a queue it never left.

**The one exception, stated rather than left to be discovered.** Foreman starts work two
ways, and only one of them follows your order absolutely. Dispatching into a fresh
worktree takes the head of the ready list, full stop. *Assigning* to an agent that is
already running scans down the list for the first item that has a free agent **in its
repo, on its harness** - so if your top item is a Codex task in repo A and the only free
agent is a Claude agent in repo B, a lower item is assigned first. That is kept
deliberately: the alternative idles a free agent to protect a position, which is the worse
trade. Your order still decides everything the scan is choosing *between*.

### Priority and labels

A task can carry a **priority** and any number of **labels**. Both are optional, both
default to nothing, and neither is ever inferred - a task is marked because you marked it.

| Priority | Reads as |
|---|---|
| **Blocker** | the only one in the danger colour, outlined so it is findable across a full board |
| **High** | |
| **Medium** | |
| *(unset)* | the default - no chip is drawn at all |
| **Low** | a deliberate demotion of something you looked at and decided can wait |

**Priority does not sort the backlog, and never moves a card.** The order is yours and
only yours - see [The backlog order is the one you
set](#the-backlog-order-is-the-one-you-set) below. The chip is the signal you scan the
column *for* when deciding what to move; it colours the card and it filters, and that is
the whole of its job.

That is a real trade and it is worth saying plainly: **a swept `P0` lands at the bottom
and stays there until somebody moves it.** A label-to-priority mapping used to lift a
swept issue up the column on its own. It no longer does, because an order a cron loop can
rearrange is not an order you set - and the next surprise would be a `P0` you had
deliberately parked at position 20 jumping back to the top overnight.

**Labels** are plain strings, not key/value pairs - `infra`, `flaky`, `Type: Bug`. They're
trimmed, de-duplicated case-insensitively (the first spelling wins, so a tag swept from
another system keeps its case), capped at 32 characters each and 12 per task. The dispatch
form takes them comma-separated and previews the chips you'll actually get, so a trailing
comma or a repeat is visibly a no-op.

The **backlog column** on the board lets you retriage in place - the chip on each card is
a picker. The Line's [Backlog drawer](ui.md#the-stage-drawers) carries the same picker on
its ready rows. The **Sitrep** shows both marks on every backlog row, and `Copy as
markdown` carries them (`- [blocker] "Fix the thing" (ship) {infra, flaky} - /repo`).

Priority and labels are pure annotation - nothing is provisioned from them and nothing is
scheduled from them - so they can be changed at any point in a task's life, including
while its agent is running (`PATCH /api/tasks/:id`). They are deliberately *not* shown on session cards yet: the
card, rail and tile each have their own mark vocabulary and adding a fourth signal to all
three is its own change.

### Harness cards

**Settings → Harnesses** draws **one card per harness** - Claude Code, Codex, Pi - each in
the harness's own accent, holding that harness's default **model** and default **effort**
side by side and a sentence restating what a dispatch of that harness will actually do.
While **Auto mode on dispatch** is enabled, cards whose harness can arm its declared
auto-mode posture through launch arguments or an embedded driver show **auto mode on**; an
excluded harness instead shows **no auto mode**, with the reason available on the badge.
The cards derive from the harness list, so a new harness lights up here as one more card
with no layout change and no stylesheet edit. The master toggle sits above them and selects
each supported harness's declared auto-mode posture. Claude's terminal launch carries
`--permission-mode auto`, while its embedded driver applies the same mode directly. Codex's
embedded driver applies **Approve for me** through app-server; a terminal launch uses
Codex's own widened-sandbox launch treatment instead. Gemini's embedded driver requests
Antigravity's **Auto** approval mode before sending the first prompt. If Antigravity
doesn't offer Auto or refuses it, Mission Control can continue in the existing, more
restrictive mode and reports the reason when the first turn settles. With the toggle off,
Gemini keeps Antigravity's own starting mode. Bypass permissions is a separate launch option.
Claude's terminal launch sets the mode in its arguments, so it applies even when a fresh
worktree's folder-trust dialog covers the session's mode-line footer.

### Default model

**Each card's model select** sets the model that harness launches on when a
dispatch doesn't name one - one per harness, because a Claude model id is not
something Codex can run. The dispatch form starts on it, so choosing well here is usually
the last time you have to think about models; the per-task picker is for the exceptions.

All three ship as **Harness default**, which means Mission Control passes **no `--model` flag
at all** and the CLI keeps using whatever you configured in the harness itself
(`/model`, `~/.claude/settings.json`, `~/.codex/config.toml`, or
`~/.pi/agent/settings.json`). That's a real setting, not
an empty one - it's how you tell Mission Control to stay out of the way, and you can
always put a card's select back to it.

The default is read **when a task launches**, not when it's created, so changing it also
changes what a task already sitting in the backlog will run on. Like every setting in
this section it applies **only to sessions Mission Control dispatched** - a session you
started yourself and the app merely discovered is never touched.

**A change takes effect on the next dispatch, with no restart.** The daemon re-reads this
config on every launch, and saving it publishes a `harnesses_config_changed` event, so a
second dashboard tab and an already-open dispatch form both re-read the defaults at once
rather than going on naming a model you have moved away from. A session **already running**
keeps the model it launched with - that is deliberate, so a restart cannot change a model
mid-conversation; only the next dispatch picks up the new value.

**Which model wins.** Four tiers, narrowest first:

1. **The task's own model**, chosen in the dispatch form. An explicit choice, so it always wins.
2. **Foreman's per-harness backlog model** (*Settings → Foreman → "&lt;harness&gt; backlog
   tasks"*), which applies **only** to a launch Foreman starts from the backlog. Leaving it on
   the harnesses default is what makes this card govern Foreman's launches too.
3. **The task kind's model** (*Settings → Models → Task kinds*), which applies only when the
   task's agent matches the agent that row names - a model id belongs to one harness, so a
   Claude id is never handed to a Codex launch. See [Models](models.md#task-kinds).
4. **This card's default model**, else no `--model` flag at all.

Tier 2 applies to **one launch** and is never written onto the task, so a task Foreman
launched still follows this card the next time it runs - and a rescheduled task carries no
model it was never explicitly pinned with. If a Foreman-launched agent is not using the model
set here, check tier 2 first - that is the setting overriding it.

Every dispatch-time picker reads the same [browser model catalog](harnesses-and-terminals.md#dispatch-time-model-catalogs).
Claude Code keeps the shipped rows from `src/shared/model.ts`. Pi mirrors every model reported by
the configured local Pi account, grouped by provider, and Codex mirrors the models its own
installation offers, ungrouped because Codex reports no provider per row. For both, the shipped
rows remain the immediate and failure fallback. The browser performs one aggregate read when it
loads, and **Retry Pi models** / **Retry Codex models** force a refresh without polling.

Loading or discovery failure never disables a picker or dispatch. A saved value missing from the
current response, including one set by a newer build or a direct `PUT` to
`/api/harnesses/config`, remains selected as **not currently reported** and still applies. The
catalog explains that it is using a last-known or built-in list instead of treating absence as
revocation. When a harness answers with an empty list - the shape a signed-out installation
returns - the notice says so and names the
[sign-in step](harnesses-and-terminals.md#dispatch-time-model-catalogs) rather than offering only
a retry.

### Default effort

**Each card's effort select** sets the reasoning level that harness starts
with when a dispatch does not name one. Claude Code and Pi
offer `low`, `medium`, `high`, `xhigh`, and `max`; Codex offers `low`, `medium`, `high`,
and `xhigh`.

All three ship as **Harness default**, so Mission Control passes no effort override and the
CLI keeps its own configured choice. Like the model default, this is resolved when the
task launches: changing it applies to already-shelved tasks unless a task selected its
own effort in the dispatch form.

A **task kind's effort** (*Settings → Models → Task kinds*) sits between the two, and is
guarded differently from the kind's model above it. The levels are one shared vocabulary, so a
level chosen for planning applies on whichever harness the task actually runs - but only if
that harness offers it *for the model this launch resolved*. Codex drops `max` on every model
but its newest two, so a `max` chosen for `plan` reaches a Codex launch on one of those and
falls back to this card's default on the others rather than passing a flag the CLI rejects.

### Advisor

Claude Code's **advisor** lets the model a session runs on (the executor) consult a stronger
model at key moments. The executor gets a server-side `advisor` tool; when it calls it, the
Anthropic API forwards the conversation to the advisor model and hands its review back. Claude
Code stores the choice as `advisorModel` in its settings, and `/advisor opus` (or `sonnet`, or
`off`) sets it. Claude Code's own recommended pairing is Sonnet as the executor with Opus as the
advisor.

**Mission Control inherits it.** Both Claude runtimes load the operator's Claude Code settings:
a Terminal pane starts the `claude` CLI with no settings-source restriction, and an Agent SDK
session loads the user, project and local layers. So when `advisorModel` is set in
`~/.claude/settings.json`, or in a project's `.claude/settings.json` or
`.claude/settings.local.json`, every eligible Claude session Mission Control dispatches runs with
that advisor, unless [Settings → Harnesses](#choosing-the-advisor-on-settings--harnesses) chooses
another for the session's model. Codex and Pi have no advisor.

**Eligibility is the CLI's decision, not Mission Control's.** The advisor works only:

- on the first-party Anthropic API, not Bedrock or Vertex;
- when the advisor feature is enabled for the account (a server-side flag, which
  `CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL=1` overrides);
- when `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` is not set, which turns it off completely;
- when the advisor is at least as capable as the executor. An Opus session with a Sonnet advisor
  does not consult it on the main conversation, though its subagents still may.

**Typing `/advisor` writes your global settings.** In any Claude session, including the composer
of an Agent SDK session, `/advisor` writes `advisorModel` to `~/.claude/settings.json`. That
changes every Claude session you start afterwards, inside Mission Control and out of it.

**Where you see it.** Each advisor call appears in the session's conversation as one line in
both renderings. A review reads "Advisor (Opus 5.5) reviewed the conversation"; when the API
returned the advisor's words, clicking the line shows them. The API can return the review
encrypted, in which case there are no words to show. A refusal reads "Advisor declined to
advise on this request", and a failed call reads "Advisor unavailable" with the API's error
code. A session whose newest turn names an advisor model carries a read-only
**Advisor: Opus 5.5** chip beside its model, on the board card and in the console header. The
chip shows only what the transcript records, never what a settings file says, so a session that
has not run a turn yet shows no chip even when an advisor is configured, and a turn that runs
without the advisor (after `/advisor off`, for example) clears it.

What the transcript records was observed on Claude Code 2.1.317 on 2026-11-03, from one
captured headless turn that called the advisor: every assistant record of that turn, including
the reply after the advisor call, carries a top-level `advisorModel`. So the chip appears from
the first turn that calls the advisor. Whether Claude Code also stamps a turn that offered the
advisor but did not call it is **inferred, not verified**: the CLI's code appears to stamp every
record of a request that carries the advisor tool, but no such turn has been captured. If it does
not, the chip shows only after turns that called the advisor, and clears after a turn that did
not. A later Claude Code version may change either behaviour.

**Spend.** Mission Control records the advisor's spend as Claude Code reports it. On Claude Code
2.1.317, verified on 2026-11-03 from one captured headless result (Sonnet advised by Opus,
committed as `test/fixtures/claude-advisor/result-frame.json`), the per-model usage
(`modelUsage`) listed the advisor model, `claude-opus-5-5`, with its own token counts and reported
cost. The per-model costs added up to the turn's `total_cost_usd`. So the session's cost and the
usage ledger carry the advisor as its own model row next to the executor's. That is what one
capture reported, not a guarantee of how every advisor call is billed; a later Claude Code
version may report it differently.

#### Choosing the advisor on Settings → Harnesses

The advisor is a harness setting, not a task field. The **Claude Code** card on
**Settings → Harnesses** carries it, below Model and Effort. Codex and Pi have no advisor, so
their cards do not show it. It has two parts:

- **Advisor**, the default for every model. **Harness default** ships selected: Mission Control
  renders nothing, so the session gets whatever your Claude Code settings name, exactly as it
  did before the setting existed. **Opus** and **Sonnet** pin that advisor, and **Off** turns
  the advisor off.
- **Advisor Overrides**, one row per model that should get something else. **+ Add model
  override** adds a row for the first model without one, starting on Opus, or on Off when Opus
  is less capable than that model. Each row picks the model and its advisor, and **×** removes
  it, so that model goes back to the default.

At launch Mission Control resolves the model the session will run on, through the same ladder
as the Model field (the task's pin, then the kind's row on **Settings → Models**, then the
harness default), and uses that model's override when it has one and the default otherwise. A
launch that passes no `--model` uses the default. The setting is read when the task launches,
so a change reaches tasks already in the backlog. A choice reaches the launch the same way on
both runtimes:

- **Opus** or **Sonnet**. The launch carries `advisorModel` in Claude Code's session-scoped flag
  layer: `--settings '{"advisorModel":"opus"}'` on a Terminal launch, and `Options.settings` on an
  Agent SDK launch. That layer sits above your user, project and local settings for this session
  only, and Mission Control never writes any settings file.
- **Off**. The launch sets `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` in the session's environment,
  the switch the eligibility list above says turns the advisor off completely, so it is expected
  to apply even when your settings name one. The verified case is the variable beside an Opus pin
  on the same launch, described below.

**Whether the advisor will be used.** Under the Advisor select a status line says whether a
dispatched session will be offered an advisor. On Harness default it reads your user settings
file (`~/.claude/settings.json`, or the file `CLAUDE_CONFIG_DIR` or `CLAUDE_SETTINGS_PATH`
names) and reports the advisor it names, for example "On: inherits Opus from
~/.claude/settings.json", or "Off" when it names none. It reports Off whatever is chosen when
`CLAUDE_CODE_DISABLE_ADVISOR_TOOL` is set in that file's `env` block or in Mission Control's own
environment, or when Claude Code is set to use Amazon Bedrock or Google Vertex AI. It is re-read
when the window regains focus. It cannot see two things: a project's own `.claude/settings.json`,
which differs per checkout, and whether your account has the advisor feature, which is a
server-side flag. "On" therefore means configured and not ruled out.

When an advisor is less capable than the model it would advise (a Sonnet advisor for an Opus
session, or Opus for Fable), the card warns that Claude Code will not consult it on the main
conversation. Mission Control still passes the choice and leaves the pairing to the CLI.

**On the dispatch form.** The Crew row has no Advisor field. Under it, a read-only line names the
advisor this launch will get and where it came from, for example "Advisor Off for Opus 5.5, from
Settings → Harnesses". It follows the Model field as you change it.

**Tasks saved with an advisor.** Before the advisor moved to Settings, a task could pin its own.
Such a pin still applies to that task at launch, ahead of the setting, so nothing already in the
backlog changes on upgrade. Its dispatch form shows "saved on this task before the advisor moved
to Settings → Harnesses" with a **Use Settings** button; saving after that clears the pin.
Switching the task's agent also clears it. A new task cannot pin one: `POST /api/tasks` ignores
an `advisorModel` field, the MCP `create_task` tool refuses it, and `update_task` and
`POST /api/tasks/:id/update` accept only `advisorModel: null`, which clears an old pin.

**Resume.** An Agent SDK session restarted by the daemon relaunches with the advisor it started
with. Continuing a conversation in a terminal resolves the advisor again, from the setting in
force for the model the session is running on.

Mission Control does not check whether your account has the advisor feature; it passes the
choice and leaves that to the CLI, under the eligibility rules listed above. What was verified,
on Claude Code 2.1.317 on 2026-11-03, is that a Sonnet session launched with an Opus pin marks
Opus as the current choice in `/advisor`, where the same launch without the pin marks "No
advisor", and that the Off variable removes the `/advisor` command even with an Opus pin on the
same launch.

How the CLI treats a pin that breaks the pairing rule or a pin on an account without the advisor
feature is **inferred, not verified**: no such launch has been observed, so the session may
ignore the pin, or the CLI may refuse to start. If the CLI refuses a launch outright, the refusal
is reported as a launch failure. Fable is not offered as an advisor, and an advisor cannot be
changed on a session that is already running.

### Session runtime

**Each card's runtime select** chooses how a dispatched session of that harness is *driven*:
in a **Terminal pane**, or embedded on the **Agent SDK**. New installations use the Agent SDK
for Claude and Codex; Pi stays in a Terminal pane because it has no embedded driver. You can
change either supported harness back to Terminal - see
[Session runtimes](sessions.md#session-runtimes-terminal-or-the-agent-sdk) for what each choice
changes, what it costs, and how to hand a session back to a terminal.

The row renders only for a harness that actually has a driver behind it (Claude and Codex
today); the others say so on the card rather than offering a control that would change
nothing. Like
the model and effort defaults beside it, it is read **when a task launches** and reaches only
the sessions Mission Control dispatches. A stored value this build cannot read, or one naming
a runtime it has no driver for, falls back to Terminal and says so on the card instead of
quietly launching something else.

## Task sources (pulling work into the backlog)

Tasks can be typed into the dispatch form or created through the MCP `create_task` tool.
Meanwhile work already exists somewhere: open issues, a triage board, an on-call queue. A
**task source** reads one of those on a schedule and files what it finds into the
[backlog](#dispatch-an-agent).

**A sweep files backlog rows and nothing else.** It never dispatches an agent, never cuts
a worktree, never resets a checkout and never types into a session. That is what makes
turning one on a much smaller decision than [GitHub Inspector](inspector-and-shipping.md#inspector-automated-pr-review) or
[Shipping](inspector-and-shipping.md#shipping-yolo-mode): the worst a broken source can do is put junk in a list you
then read and delete. The sweep itself never auto-dispatches. Once filed, a task follows the
separately configured [backlog autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet)
like any other backlog row - and a new source files them **parked**, with **Allow backlog
autopilot** off, so a sweep's twenty-five rows are a list you triage rather than work that
starts dispatching before you have read a title. Enabling a row is you saying yes to that
row; turn **Allow backlog autopilot** on for a source whose upstream is already curated and
every later sweep of it files ready-to-schedule tasks instead.

Work goes the other way in two places, and neither of them is the sweep loop. **[Push a task
to GitHub](#push-a-task-to-github)**, from a backlog task's own editor, files one task
upstream on a per-task click. And a source you have switched
**[writing back](#writing-back-to-the-source)** on comments back onto the items it swept as
the work on them moves. That second one is unattended, which is why all three of its
switches start off and are given per source.

**[Settings](skills-and-settings.md#settings) → Task sources** (the ⚙ gear, or <kbd>⌘</kbd><kbd>,</kbd>) configures
them, as master-detail: a directory summarizing which sources are healthy, awaiting a current
sweep, paused, or need attention, beside the editor for the one you selected. Search it or
filter by health and source type; the metrics strip above counts the whole set either way.
Add one from the inline form above the list by picking a kind and the repo its tasks should
be filed against; it arrives **switched off**, because adding a source is configuration and
turning it on is consent. Per source:

| Control | What it does |
|---|---|
| **Enable** | whether the background loop sweeps it. Off, it still sweeps on demand |
| **Files tasks against** | the repo swept tasks are based on, resolved server-side so a typo can't enter |
| **Sweep every** | how often, clamped to 1 minute - 24 hours. Default 15 minutes |
| **Most tasks per sweep** | hard cap, default 25. What it drops is logged and reported, never silently truncated |
| **What a swept task looks like** | the agent, kind, priority and labels every task from this source carries, plus whether backlog autopilot may schedule it. The agent may be left on **Inherit**, which takes the [task kind's agent](models.md#task-kinds) as each row is filed rather than pinning one here. **Allow backlog autopilot** starts **off**, so new tasks from this source arrive [parked](#hold-a-backlog-item-back) for review; they can still be enabled or launched manually. Turn it on once the source's upstream is curated enough to schedule unread |
| **Sweep now** | run it once, right now, and see what it filed and refreshed |
| **Keep imported backlog tasks updated** | off by default; refresh source details for unstarted backlog tasks on each sweep, preserving local edits and showing conflicts for review |
| **Check it works** | can this source reach its upstream with the credential it needs, and does its filter run? Each kind checks and names its own: `gh` for GitHub issues; the selected local credential, acli OAuth login, or UpstartClaw Jira skill for Jira |
| **Forget seen items** | make everything this source has filed fileable again |
| **Delete source** | red button at the bottom of the source editor, beside the other source actions; removes the selected Jira or GitHub source |
| **Writing back to the item** | whether this source [writes back](#writing-back-to-the-source) onto the items it swept - a comment when a pull request opens, a comment when the task completes, and optionally resolving the item. All three start **off**: everything else here only reads the upstream, and these write to it |
| **Retry / Discard queue** | repair or drop what this source still owes its items. See [Writing back to the source](#writing-back-to-the-source) for what each queue state means and why an unknown outcome is retried separately |

If a configured checkout is renamed or removed, its stored source stays editable. An unchanged
missing path does not block adding, repairing, or removing sources; every new or changed path still
has to resolve to a Git repository before Mission Control stores it.

Pausing clears the source's previous health, so re-enabling it cannot inherit a stale
healthy result. It remains pending until the next sweep; a manual sweep run while paused
already counts as that fresh result.

### GitHub issues

The first kind, and the shape every other one follows. **Auth is the `gh` CLI**, run inside the repo, so this
feature stores no token, opens no OAuth flow and adds no new secret - if `gh auth status`
works in that checkout, the source works.

| Filter | Meaning |
|---|---|
| **Repository** | `owner/repo`; blank resolves from the checkout, see [Which repository a source names](#which-repository-a-source-names) |
| **Labels (any of)** | match issues carrying **any** of these. Blank matches all |
| **Assignee** | anyone / assigned to me / unassigned. One choice, not two switches - "assigned to me *and* unassigned" selects nothing, so it isn't expressible |
| **Milestone** | restrict to one milestone |
| **Issues per sweep** | how many `gh` is asked for |
| **Copy labels** | put the issue's GitHub labels on the task, case intact |
| **Priority from a label** | map a GitHub label to a [priority](#priority-and-labels), e.g. `P0` → Blocker. The first mapped label the issue carries wins |

#### Task kind from a GitHub label

Label mapping starts enabled for GitHub Issues sources. Rules run in the order shown below.

| GitHub label | Task kind |
|---|---|
| `bug` | `bugfix` |
| `feature` | `ship` |
| `enhancement` | `ship` |
| `documentation` | `document` |

The first matching rule wins regardless of the label order GitHub returns. Full names match
case-insensitively, so `BUG` matches `bug`. A label such as `Type: Bug` needs its own rule.
Classification reads the issue's GitHub labels even with **Copy labels** off. The source's
**Kind** supplies the fallback for issues with no matching rule. A label added locally or set
as a source default has no effect on classification.

**GitHub task kind mapping editor** (`github-kind-mapping-editor`) is on by default (switch it off
under **Settings > Feature flags > Advanced**) and enables **Advanced** on a GitHub Issues
source. Add, edit, reorder, or remove rules, or reset the list to the starter rules. Each label
can appear once regardless of case. Turning mapping off gives new imports the source kind
and pauses kind refresh for existing tasks. The source keeps using its saved mapping when
the editor is hidden.

New imports use the selected kind's [After work workflow](workflows.md#built-in-workflows) and the kind's
agent unless the source names an agent. [Model and effort defaults](models.md#task-kinds)
resolve at launch from the task's kind and harness, with the usual task and launch overrides.

#### Which repository a source names

Every `gh` call the source makes names its repository with `--repo`: the sweep, **Check it
works**, **Create GitHub issue**, and a write-back to an item that carries neither an
`owner/repo#123` id nor a URL. A filled-in **Repository** is used as written. A blank one is
resolved again on every one of those calls, in this order:

1. The checkout's gh default, the pin `gh repo set-default` writes, when it names a GitHub
   remote.
2. Otherwise the checkout's `origin`, when it is on GitHub.
3. Otherwise an error naming the checkout and its remotes, which becomes the sweep's, the
   check's or the create's error. Nothing runs against a repository nobody chose.

`gh`'s own choice is never used. Left to choose, `gh` prefers a remote called `upstream`, so in
a fork checkout it would sweep the parent repository, and an organization that enforces SAML
SSO refuses that with "Resource protected by organization SAML enforcement". A blank stored
value stays blank, so it follows the checkout's remotes and pin with no migration.

A call that SAML SSO refuses anyway says so on the source, in place of gh's raw GraphQL line:
the repository it named, the refusing organization, gh's authorize link, and "To use your fork
instead, set Repository on this source or pin `gh repo set-default`." When a gh default pin on
another remote chose that repository, the message names the pin. When the issue's own id or URL
named it, as it does for most write-backs and every linked-issue read, neither setting would
move the call, so the message offers only the authorize link. Every other failure keeps gh's
first line. See [Resource protected by organization SAML
enforcement](troubleshooting.md#resource-protected-by-organization-saml-enforcement).

While **Repository** is blank, the editor shows what it resolves to under the field:
"Resolves to `owner/name` (from origin)", "(from gh default)" when the pin names a different
repository than `origin`, or the resolver's error. The daemon computes it with the same
resolver on every read of the panel, so it is what the next sweep will name. A filled-in
**Repository** shows nothing extra.

#### Mission Control pins gh's default repository to origin

The daemon's own calls name their repository, but an agent's improvised `gh issue view 12`,
or a bare `gh` in the operator's terminal, still lets `gh` choose, and in a fork checkout that
is the parent. So Mission Control writes the pin itself, `remote.origin.gh-resolved base`,
the same entry `gh repo set-default` writes, when all of these hold:

- no remote already carries a `gh-resolved` pin, so an existing pin is never overwritten;
- the checkout has more than one remote on GitHub;
- `origin` is one of them.

It checks every repository a task is prepared with, before its session starts, and a task
source's checkout when the source is saved and on its first sweep. The write goes into the
clone's shared config, so it covers every worktree of that clone, and the daemon logs it
once per clone. A failed write is logged and blocks nothing, because the daemon's own calls
never depend on the pin. The pin names `origin`'s own repository, so the editor's hint still
reads "(from origin)".

Undo it with `gh repo set-default --unset` in the checkout, or pin another remote with
`gh repo set-default`. Mission Control also records `mission.ghDefaultPinned` in the clone's
config, which that command leaves in place, so it never writes the pin back after an undo.
Remove that key (`git config --unset mission.ghDefaultPinned`) to let it pin again.
`gh pr create` ignores the pin and always targets a fork's parent, which is why Mission
Control's own pull request command opens through the REST API with an explicit repository.

Each issue becomes one task: its title, and an intent carrying the issue's **URL and body**,
so the agent's first prompt has the actual text rather than a number to go and look up.

Blocking links come with it: the sweep asks `gh` for each issue's `blockedBy` and `parent`,
and the issues blocking it arrive as the task's dependencies. See [Blocking links become
dependencies](#blocking-links-become-dependencies). Those fields need gh 2.101 or newer. An older
`gh` refuses them, and the sweep then asks again without them: issues are still filed and kept
updated, but without their blocking links or parent, and keep-updated leaves a task's existing
dependencies and parent as they are until `gh` is upgraded.

#### Sweeping the public product-feedback tracker

The [Feedback form](ui.md#report-product-feedback) and the agent's report tool both file into
one public repository, and every report they file carries `status:needs-triage`. A GitHub
Issues source pointed at that repository with **Labels (any of)** set to
`status:needs-triage` and **Copy labels** on therefore sweeps exactly the untriaged reports
and puts the type and source labels - `bug`, `feature-request`, `documentation`, `usability`,
`other`, `source:dashboard`, `source:agent` - onto the backlog task, so what arrived from a
person and what arrived from an agent stay distinguishable in the backlog. Removing
`status:needs-triage` upstream is then how a report leaves the sweep.

None of that is created by reporting. Submitting a report files an issue and nothing more:
it does not create the public repository, create its eight labels, configure this source, or
schedule anything. An operator sets all four up once, deliberately.

**A broken `gh` never reads as "no issues".** A non-zero exit, unparseable output or an
abandoned sweep is reported as an error on the source and shown in the panel - because an
empty sweep and a broken one are otherwise indistinguishable, and the difference is a week
of silence.

### Push a task to GitHub

The one thing that goes **outward**. Open a shelved task in [its own
editor](#edit-a-shelved-task) and, above the fields, **Create GitHub issue** files it as an
issue in the repository a configured GitHub source names ([resolved the same way as its
sweep](#which-repository-a-source-names) when **Repository** is blank). Only an issue URL on
exactly that repository counts as created. The task **stays in the backlog**;
what changes is that it now carries a link to the issue, shown in that same spot - which is
also where a task that was *swept in* shows the issue it came from.

The issue carries the task's **title**, its **text** as the body, and one label for each of
the source's **Labels (any of)** filter labels - so the issue this files matches the filter
that would find it, rather than creating work its own source cannot see. Nothing else about
the task goes upstream: not its priority, not its repo path, not its status.

The action appears only when a **GitHub Issues source is configured for that task's repo**;
otherwise the spot says so, and names what to add. There is no sourceless fallback, because
"which repository, with which credential" is exactly what a source already answers. Jira
sources do **not** accept pushes - creating a Jira issue means a project key, an issue type
and whatever fields that project marks required, which is a configuration surface of its own
- so a Jira source is never offered here rather than failing when pressed.

Three rules worth knowing before you press it:

- **A label that does not exist on the repo is a hard failure.** `gh` refuses the whole
  create, and its own message - naming the label - is printed beside the button, which stays
  live. Nothing was published, so fixing the label or the filter and pressing again cannot
  duplicate anything.
- **The issue is never filed twice by the sweep that could see it.** The push writes the
  source's [seen ledger](#a-task-you-delete-stays-deleted) row and the task's link in one
  transaction, so the next sweep of that source skips the issue it just created. As with
  everything in that ledger it outlives the task: push a task, delete it, and no sweep files
  it back.
- **"Check GitHub before retrying" means check GitHub before retrying.** If `gh` never
  reports back - a timeout, a killed process - the issue may exist and there is no way to
  tell from here. That answer says so and **removes** the button rather than disabling it,
  because the only safe next move is to look. A press that was merely *refused* is the
  opposite case and keeps its button. The two are told apart by the daemon, not by reading
  the sentence.

Save your edits first: the issue is composed from the task **as the daemon holds it**, so
the button is disabled (and says why) while the form has unsaved changes.

### Writing back to the source

A task swept from an issue gets worked, opens a pull request, and finishes - and by default
the issue it came from never hears about any of it. Somebody reading the tracker sees an
item sitting open with no link to the work; somebody reading the backlog sees a done task
whose upstream is still waiting.

**Writing back to the item** closes that loop, per source, in the source's own editor. Three
switches, all **off** until you turn them on, because everything else about a source only
*reads* somebody else's tracker and these *write* to it:

| Switch | What it writes, and when |
|---|---|
| **Comment when a pull request opens** | the first pull request linked to a task swept by this source is commented onto its item, once per repository the task touched - so a task that opened three pull requests names all three |
| **Comment when the task completes** | the task's own outcome, and its pull request, are commented onto the item when the task finishes |
| **Also resolve the item upstream** | additionally marks the item finished. Nested under the completion trigger and **unavailable until that is on**, because a resolve with nothing to fire it would read as armed while nothing ever resolved |

A kind that cannot write back in this build renders its switches **disabled with the
reason** rather than hiding them: "this build can't" and "you haven't turned it on" are
different facts, and hiding one makes them look identical.

For a GitHub Issues source, a comment is `gh issue comment` and a resolve is
`gh issue close` - through the CLI you are already signed in to, so this adds no token and
no new secret. **Close reason** beside the switches picks what GitHub records:
*Completed* or *Not planned*.

**Nothing leaves the process at the moment it is observed.** A pull request being linked and
a task completing each write one durable row into a delivery queue; a worker drains it on
its own tick, and re-reads the source's live consent before it spends anything. Two
consequences worth knowing:

- **A completion is held briefly before it is written**, and re-checked. Mission Control can
  conclude a task from an idle agent and then reverse that conclusion when the agent turns
  out to still be working, so both the completion comment and the resolve wait out a settle
  window and are **cancelled** if the task turns out not to be finished after all. A pull
  request comment is not held: a pull request that opened stays opened.
- **A restart, a re-observation and a repeated poller tick all cost nothing.** Each owed
  delivery is one row keyed by what makes it that delivery, so the same fact seen twice is
  filed once.

The source's editor reports the queue in one line, and the states it distinguishes are the
whole point:

| State | What it means |
|---|---|
| **waiting** | owed and not yet attempted, or waiting out a backoff or the settle window |
| **failed** | refused until the attempts ran out. **Nothing was written**, so retrying is safe |
| **may already have landed** | the write never reported back - a timeout, a killed process. It **may** have commented or closed, and there is no way to tell from here |
| **delivered** | the upstream accepted it |

A delivery can also be **cancelled** - the source was removed, a switch was turned off, or
the task turned out not to be finished after all. Those are not counted in that line and are
not retried by either control: the world moved on, and re-running one would be a new
decision rather than a retry.

Three controls sit under that line:

- **Retry failed** puts the refusals back on the wire. A refusal is proof nothing was
  written, so this cannot duplicate anything.
- **Retry including unknown** additionally retries the deliveries whose outcome could not be
  read. **Check the items upstream first.** That is a separate press rather than a wider
  default because pressing it is you asserting you have looked: a duplicated comment is
  noise, but a duplicated resolve can re-close an item somebody deliberately reopened.
- **Discard queue** drops everything this source owes and the record of what it delivered -
  the counterpart to **Forget seen items**, and the way out for somebody who turned a switch
  on by mistake. It asks first, because it cannot take back a comment already posted. It
  leaves the switches exactly as they are; turn them off separately if you want the queue to
  stop refilling.

A source whose queue is stuck - anything failed, or anything unknown - lights the same
[Settings](skills-and-settings.md#settings) dot a failing sweep does, because a delivery
nobody notices is the failure this surface exists to prevent.

### Jira

Points at a **JQL filter** and files each issue it matches as one backlog task. Same
contract as the GitHub source in every way that matters: it files backlog rows and nothing
else, it never dispatches, and a task you delete stays deleted.

| Field | Meaning |
|---|---|
| **Jira site** | your Jira Cloud host, e.g. `your-org.atlassian.net`. Paste a whole browser URL if it's easier - it is parsed and reduced to its host. Two refusals guard the credential: a value carrying one (`your-org.atlassian.net@elsewhere.example`) is **refused rather than reduced**, because that string names `elsewhere.example` as the server; and the REST rung will only authenticate to **Jira Cloud** unless you name the host in `JIRA_ALLOWED_HOSTS` (below). Defaults to `upstartnetwork.atlassian.net` |
| **Query via** | **Jira CLI or API token** keeps the existing local credential ladder. **Atlassian CLI (acli)** uses acli's own OAuth login, with no Jira environment variables. **UpstartClaw Claude skill** invokes `upstartclaw-core:working-with-jira`, discovers the deferred Atlassian JQL tool, and calls it directly. The latter is deliberately limited to Upstart Jira and requires completed interactive UpstartClaw setup |
| **JQL filter** | the query, exactly as Jira's own search bar takes it. **Blank sweeps nothing**, and the panel says so rather than letting it look healthy |
| **Issues per page** | how many issues **one request** asks Jira for. Over REST a sweep keeps asking until the filter is exhausted, so this is a request size rather than a limit on what it finds; over the `jira` CLI it *is* the whole request, because that CLI cannot be asked for a second page (below). What actually gets *filed* is bounded by **Most tasks per sweep** above |
| **Take each task's priority from the Jira issue's own** | maps Jira's priority onto the [task's](#priority-and-labels): Highest/Blocker/Critical/`P0` → Blocker, High/Major/`P1` → High, Medium/`P2` → Med, Low/Lowest/Minor/`P3`/`P4` → Low. A name from a custom scheme leaves the source's default in place rather than inventing one. Off, every swept task takes the source's default |

Everything else a Jira query needs - project, status, assignee, labels, ordering - is
already *in* the JQL, so it isn't re-expressed as controls beside it. One place to say one
thing.

Each issue becomes one task: its summary as the title, and an intent carrying
`Jira issue MC-123: <summary>`, the **browse URL**, and the issue's **description**, so the
agent's first prompt has the actual text rather than a key to go and look up. Descriptions
arrive from Jira Cloud as ADF (a document tree, not a string) and are flattened to the text
a human wrote; anything past 4000 characters is truncated and says so.

**A sweep reads the whole filter, not its first page** - over REST or through UpstartClaw. The
selected path pages until the result set is exhausted, and the
[ledger](#a-task-you-delete-stays-deleted) is what stops the next sweep
re-filing any of it, so a queue of 400 issues drains at **Most tasks per sweep** per sweep instead
of stopping after the first page forever. One sweep processes at most **1000 issues** over at most
**50 requests**, whichever it reaches first; a filter bigger than that has a tail no sweep can
reach, so it says so on the source rather than truncating silently.

**The `jira` CLI cannot page, and the source no longer pretends it can.** That CLI ignores the
offset half of its own `--paginate` argument against Jira's search API, so asking for a second
page returns the first one again. This source therefore makes **one** CLI request - asking for one
issue more than the page size, which is an exact test for whether anything follows - and then:

- **fits in one request** → that is the whole filter, and the sweep is complete;
- **more than that, and `JIRA_API_TOKEN` + `JIRA_EMAIL` are set** → the REST rung takes the filter
  from the top and pages it properly;
- **more than that, with no credential** → the request it *did* read is filed, plus a sentence
  saying the tail is out of reach and naming the two ways to change that (set the variables, or
  narrow the JQL). Work still arrives; it is just bounded, and it says so.

**The query method is explicit, and no method stores a secret.**

The local method uses this ladder:

1. Your **`jira` CLI** ([`ankitpokhrel/jira-cli`](https://github.com/ankitpokhrel/jira-cli),
   `brew install ankitpokhrel/jira-cli/jira-cli` then `jira init`), if it's on the daemon's
   `PATH`. It already knows your site and your login, so this is the `gh` trade again.
2. Otherwise **`JIRA_API_TOKEN` + `JIRA_EMAIL`** from the daemon's own environment, against
   Jira's REST search API. Both are needed - basic auth is the pair - and neither is ever
   written to Mission Control's database.

The **Atlassian CLI (acli)** method needs a one-time install and sign-in. **Settings → Setup →
Jira** checks both and runs each in a visible terminal, or run them yourself:

```sh
brew install atlassian/acli/acli
acli jira auth login --web
```

If Mission Control cannot find an installed acli, set `MISSION_ACLI_BIN` to its path. When a
source's **Files tasks against** checkout has been moved or deleted, every check, sweep and
write-back names that directory instead: the CLI starts in the checkout, and a missing working
directory is refused with the same `ENOENT` a missing binary produces, so it is reported as
its own fault rather than as "not installed".

The contract behavior below was verified on **2026-11-02** with `acli version 1.3.40-stable`;
see the [read-only capture record](../test/fixtures/acli/README.md). These are version-specific
observations to recheck when updating acli.

Select **Atlassian CLI (acli)** in **Query via**, set **Jira site** to the site acli is
logged in to, and press **Check it works**. Every check, sweep and linked read first proves
that `acli jira auth status` names that site. A missing, unknown or different active site
files nothing and names the fix (`acli jira auth login --web` or `acli jira auth switch`).
Search results carrying another public site's `self` URL also refuse the whole sweep. Captured
[search responses](../test/fixtures/acli/search-one.json) instead carry internal
`jira-prod-<region>-<number>-<number>.prod.atl-paas.net` HTTPS issue URLs. Those exact-format API links are normalized to the configured public site
for browse links. They do not identify a tenant, so every search checks auth status again
before returning any results; a changed, failed or unknown site discards the entire result.
The CLI has no per-command site flag: switching to another site and back entirely during a
search cannot be detected. Keep the active login stable while reads run. This method
uses acli only, with no fallback to `jira` or `JIRA_API_TOKEN`, and Mission Control never
reads acli's keychain entry or stores its OAuth credential.

acli reads with `--paginate --limit 1001`: up to 1000 issues plus one probe row. The
[paginated capture](../test/fixtures/acli/search-paginate.json) shows `--paginate` honoring the
total `--limit` in the verified version; **Issues per page** does not change this acli bound.
A larger filter files the bounded results and shows the
existing too-broad advisory so you can narrow the JQL. Empty results are healthy. The
same summary, ADF description, browse link and priority mapper serves every query method.

For comments, pull request links, status moves and write-site safety, see
[Writing the pull request back onto the issue](#writing-the-pull-request-back-onto-the-issue).

The UpstartClaw method starts a fresh unattended Claude Code call with user settings enabled. It
exposes only `Skill`, `ToolSearch`, and the five exact read-only `searchJiraIssuesUsingJql`
registrations shipped by the Upstart Claude extensions: `plugin_upstartclaw-core_atlassian`,
`atlassian`, `jira`, `plugin_atlassian_atlassian`, and `claude_ai_Atlassian_Rovo`. It pre-approves
only those registrations, invokes `upstartclaw-core:working-with-jira` first, and sends the
configured JQL unchanged. Unknown aliases, Glean, web search, filesystem tools, and write-capable
Jira tools are unavailable. The third-party `mcp-atlassian` server's `jira_search` operation is
not included because it has a different tool contract. The returned issue
pages are read from the MCP provider's structured tool results and validated before entering the
same mapper and deduplication ledger as a local answer. Jira's own `hasNextPage` and `endCursor`
values decide whether another request is required; Claude's final summary cannot mark an
incomplete filter healthy. Loading user settings also means user-level Claude hooks can run on every **Check it
works** call and scheduled sweep; selecting this query method is the operator's explicit opt-in
to that unattended behavior. Select it only for `upstartnetwork.atlassian.net`; install
`upstartclaw-core` and finish `/upstartclaw-core:setup` interactively first. A selected source
refuses before starting Claude when the JQL is blank, the site is not Upstart Jira, or setup is
incomplete.

If the CLI is installed but can't answer (a common half-configured machine: `jira` on
`PATH`, `jira init` never run, tokens exported for shell helpers), the credential is tried
as a **fallback** rather than the source being declared broken with a working path unused.
When neither works, both reasons are reported.

**Where the token may go is constrained, not just where it comes from.** The REST rung sends
`JIRA_API_TOKEN` in an `Authorization` header, so it will only do that for a **Jira Cloud** host
(`*.atlassian.net`). A self-hosted instance - or anything else - must be named in
`JIRA_ALLOWED_HOSTS` in the daemon's environment, comma-separated, with `*.example.internal`
allowed for a whole domain. Otherwise the source refuses **before making any request** and says so.

That is not only about typos. `PUT /api/task-sources/config` is a localhost route and this daemon
dispatches agents onto the same machine, so a config write is a way to *aim* the credential: a
lookalike host in a pasted runbook, or a prompt-injected agent writing a source, would otherwise
exfiltrate the token rather than merely misconfigure a sweep. **The `jira` CLI rung is unaffected**
either way, because it authenticates with its own configuration and never receives this token - so
a self-hosted Jira reached through the CLI needs no allowlist entry at all.

Two operational notes. The environment is the **daemon's**, read when it sweeps - exporting
the variables in a shell after the daemon started does not reach it, so restart the daemon
(`make restart`) after adding them. Behind a TLS-inspecting VPN the REST rung trusts the
proxy's CA when it is in the operating system's certificate store (the macOS keychain), which the
daemon adds to Node's roots at start, or in `NODE_EXTRA_CA_CERTS` in that same environment;
certificate verification is never disabled to work around it.

**A broken credential never reads as "no issues".** That is the whole reason `preflight`
exists, and **Check it works** distinguishes, each naming one thing to go and do:

| What it says | What to do |
|---|---|
| `set a JQL query in this source's settings` | the filter is empty - paste one |
| `UpstartClaw is not installed and fully set up` | install `upstartclaw-core`, then run `/upstartclaw-core:setup` in an interactive Claude Code session |
| `UpstartClaw queries Upstart Jira only` | restore `upstartnetwork.atlassian.net`, or select the local query method for another Jira site |
| `no way to reach Jira: install the CLI … or set JIRA_API_TOKEN and JIRA_EMAIL` | neither rung is available |
| `JIRA_API_TOKEN is set but JIRA_EMAIL is not` | half a credential, named as the half that's missing |
| `the jira CLI is installed but not configured … run jira init` | installed, never pointed at a site |
| `the jira CLI is not authenticated` / `Jira rejected the JIRA_API_TOKEN / JIRA_EMAIL credential (HTTP 401)` | the credential is wrong or expired |
| `Jira could not run this query (HTTP 400) - <what Jira said>` | the JQL is the problem, not the credential |
| `could not reach Jira at <host> (ECONNREFUSED)` | wrong host, or the VPN/CA above. The code in brackets is the cause - `ENOTFOUND` is a typo'd host, a certificate error is the proxy's CA missing from the system store and `NODE_EXTRA_CA_CERTS` |
| `the jira CLI did not answer within 20s - it may be waiting for input` | the CLI is prompting, which a background sweep cannot answer. Run it once by hand to see what it wants |
| `the Jira site must be a host, not a URL carrying a credential` | the site names one server and would send the token to another - set it to the host on its own |
| `refusing to send JIRA_API_TOKEN to <host>` | that host is not Jira Cloud and is not in `JIRA_ALLOWED_HOSTS`. Name it there if it really is your Jira; the CLI rung keeps working regardless |
| `this jira CLI does not support --paginate` | too old to be asked for a bounded request at all. `brew upgrade jira-cli`, or set the two variables so the REST rung is used instead |
| `this filter is larger than one sweep can read` | more than 1000 issues (or 50 requests) match, so the tail is unreachable - narrow the JQL |

A sweep reports the same sentences on the source itself, so a failure that happens at 3am
is still legible at 9am - plus two that only a sweep can reach, since they are about paging
and a preflight reads a single page:

| What the source says | What to do |
|---|---|
| `this filter has more issues than the N one jira CLI request returns` | the CLI cannot page (above). The newest N are filed; set `JIRA_API_TOKEN` + `JIRA_EMAIL` so the REST rung can reach the rest, or narrow the JQL |
| `Jira returned the same page again instead of the next one` | a REST cursor that is not advancing - suspect a caching proxy between the daemon and Jira |

The one non-zero exit that is *not* a failure: `jira-cli` exits non-zero to say "no result
found for given query", which is a filter that is simply up to date and stays **healthy**.

#### Writing the pull request back onto the issue

A Jira source can also write *outward*, onto the issue a task was swept from. It is off by
default and stays off until somebody turns it on per source - writing on somebody else's
ticket is consent, not configuration. Two things can be written:

- a **remote link**, which is where a person looks on the issue for "what work touched
  this". It carries the pull request's URL as its `globalId`, which is Jira's identity for a
  link - so posting it twice **updates the one link** rather than adding a second, and a
  retry after a half-delivered write costs nothing;
- a **comment**, which is what reaches the activity feed and sends a notification. It says
  what opened the pull request, the pull request's URL, the completion's own words when it
  left any, and the task's title. Nothing about Mission Control's internals goes in it.

Both by default, because they answer different questions. A local source can be set to one
or the other.

**For the local method, the remote link needs `JIRA_API_TOKEN` + `JIRA_EMAIL`.** The `jira` CLI has no remote-link
command at all, so on a CLI-only machine that half cannot run. The comment still goes, and
the source reports what it did and what it could not - rather than failing the whole
delivery, which would retry a comment that has no idempotency of its own and leave one per
attempt on the issue. A source set to **remote link only** on a machine with no credential
refuses and says so, because then there is nothing it can do at all.

**A resolve needs a target status, named on the source.** Jira has no single "close": a
project's own workflow decides both what finished is called and which transitions are
reachable from where an issue is standing right now. So the status is per source and typed
by a person - it cannot be inferred, and inferring it would move somebody's ticket somewhere
they did not ask for. On the local method it is matched case-insensitively against both the transition's own
name and the status it lands in, since the board shows one and the workflow button may say
the other.

When it does not fit, the local method's refusal names the transitions that **are** available from where
the issue is:

```
MC-431 cannot move to "Done" from "In Review" - available from here:
Ready for QA (to QA), Reject (to Rejected). Set this source's resolve status to one of those
```

That sentence is the whole point. The alternative to it is a bare "transition failed", which
sends the reader to Jira's workflow administration screens to work out what this source
should have said. An issue already standing in the target status is reported as **already
there** rather than transitioned again.

**Resolving through the local method therefore needs `JIRA_API_TOKEN` + `JIRA_EMAIL`, and refuses up front without
them.** That list is the reason. The `jira` CLI can *move* an issue but cannot be asked what
an issue is able to do - jira-cli ships no command that lists transitions, and its own move
error prints them on recent versions and not on older ones. On a CLI-only machine the good
case would work and the bad case would be unactionable, so the capability is required rather
than discovered one issue at a time: a source with resolve on and no credential refuses
before it spawns anything, naming the credential as the fix. With the credential present the
CLI still goes first, exactly as a sweep does, and only a move it *refuses* is handed to the
credential rung - which then either performs it or refuses with the list above. Commenting
and remote links are unaffected: `annotate` still works on the CLI alone.

**acli write-back uses its OAuth login, with no Jira environment variables.** Every link style
posts the Mission Control comment with a clickable pull request link. acli has no remote-link
command: **Remote link and comment** and **Remote link only** report that link as unavailable
while delivering the comment. A completion without a pull request still posts its comment.
Only `https://github.com/<owner>/<repo>/pull/<number>` URLs receive a clickable link in an
acli comment; query strings, fragments and a trailing slash are allowed. Other supplied
completion URLs remain readable as plain text.
Write diagnostics redact known credential shapes, Authorization fields, email addresses and SSN-like
identifiers before reaching the ledger, logs or settings. Normal workflow reasons remain
available; an unrecognized transition response is not copied into the diagnostic.
No local CLI or REST credential fallback is attempted.

Resolving reads the current status, moves to the configured **Target status**, and confirms it
with another read. The Phase 1
[read-only capture record](../test/fixtures/acli/README.md), verified on **2026-11-02** with
`acli version 1.3.40-stable`, records `transitions: null` in both the
[status view](../test/fixtures/acli/view-status.json) and
[`*all` view](../test/fixtures/acli/view-all.json). These captures cover one issue in that
version; transition data may differ for other issues, workflows or releases. Recheck when
updating acli. On this evidence Mission Control skips an extra transition probe and moves by
status name. If a status response supplies a transition list, it constrains the move. A configured
status or a matched transition destination that is already current settles without writing. A refusal
names the current status and quotes acli's reason, which may list reachable statuses. Select a
reachable status in the source settings.

Each write requires fresh positive proof of the configured site and checks it again afterwards.
Status reads also check the site before and after. A missing, unknown or mismatched site before
the write refuses without writing. A site change after a write, a killed write, or a failed
confirming read reports an unknown outcome and is never retried automatically. Check the issue
on both named sites before manually retrying a site mismatch. The verified CLI version cannot
pin a command to a site, so switching away and back entirely within a command remains undetectable.

Everything else about a resolve is arranged around one rule: **an outcome that cannot be
read is never retried automatically**. A refusal Jira actually sent means nothing was
written, and the queue may safely try again once the source is fixed. A timeout, or a CLI
that died without reporting, means Jira *may* have done it - so the queue stops and says to
go and look, because a repeated transition undoes a person rather than adding to a list.

Two limits worth knowing before turning it on:

- **The UpstartClaw query method is read-only.** It reaches Jira through one search tool and
  nothing else, so a source using it refuses to write back and names the two rungs that can.
  Widening that tool grant is a separate decision about what a Claude plugin may do.
- **The credential goes only where the sweep's does.** The write path runs through the same
  egress guard, so `JIRA_API_TOKEN` still reaches Jira Cloud and whatever is named in
  `JIRA_ALLOWED_HOSTS`, and nothing else. The `jira` CLI rung is unaffected either way, since
  it uses its own credentials - so on a host the token may not reach, the comment still goes
  through the CLI and the remote link says why it did not.


### Blocking links become dependencies

A source whose kind can report blocking links (GitHub issues can; Jira cannot yet) files each
item with the items blocking it as [dependencies](#resolve-a-stopped-dependency), on the same
insert, so a swept task is never visible unblocked:

- A blocker that is already one of your tasks, still backlogged or running under a live session,
  becomes an ordinary task dependency (the same rule that decides what you can select by hand). It follows that task to its merge like one you selected yourself. Blockers
  filed by the same sweep are filed first, so the order issues are listed in does not matter.
  Issues that block each other upstream would leave two tasks waiting on each other, so the one
  that would close the cycle is not filed: the sweep reports it as refused, and files it once the
  cycle is broken upstream.
- Any other blocker - outside the source's filter, in another repository, or linked to a task
  that is still starting, already finished, or stopped - becomes a **source dependency** on the
  external item. It
  is released when the item closes as completed. Closed as not planned, the card shows the
  [stopped-dependency warning](#resolve-a-stopped-dependency).
- A **parent** (sub-issue) link is never a dependency. A parent is the larger piece of work an
  item belongs to, not something it waits on. It is kept for display instead: the task
  editor shows **Sub-issue of #M** beside the **Filed upstream as** link, linking to the
  parent. The parent is recorded when the item is filed and on every
  [keep-updated refresh](#keeping-imported-backlog-tasks-updated).

Each sweep re-reads the external items that waiting source dependencies name (for GitHub, one
`gh issue view` each), at most 25 per sweep, least recently checked first, with a deadline of its
own so a slow sweep or refresh cannot crowd it out. A failed read never changes a dependency's
state. An item whose own read failed moves to the back of that queue, and so does a whole batch
the deadline cut off, so a few slow links cannot hold the rest.
Whether the source is enabled or not, **Sweep now** runs the same re-check.
The links are read when an item is first filed. A blocking link added or removed upstream
afterwards changes the task's dependencies only with
[Keep imported backlog tasks updated](#keeping-imported-backlog-tasks-updated) on. The usual
rules still hold: a dependency that would close a cycle is refused, and removing one in the task
editor or from the warning stays removed: with that setting on, a later upstream change to the
item's blocking links is offered for review rather than applied over it. Only a sweep creates a source dependency: the task editor and the
task API can keep or remove one, never add one.

A source dependency is stored in the task's existing dependency list, so no migration is
involved. A build that does not recognize an edge's type keeps it, treats it as unsatisfied,
and writes it back unchanged, so running an older build never releases work a newer one was
holding back.

### A task you delete stays deleted

Each source keeps its own ledger of what it has already filed, keyed on the item's id in
the external system. **That ledger outlives the task.** Delete a swept task and the next
sweep does *not* re-file it - otherwise the source would be impossible to say no to, and
Delete would be a snooze button that doesn't even snooze.

The way back is deliberate: **Forget seen items** on that source clears its ledger, and the
next sweep files everything again. Removing a source clears it too, so re-adding one
doesn't leave it permanently silent.

### Close a source item when deleting a backlog task

**Close source item when deleting backlog tasks** (`backlog-delete-close-source`) is on by default
(switch it off under **Settings > Feature flags > Advanced**) and offers an optional upstream
close/resolve step whenever you delete a single source-linked backlog task from the Backlog editor
or Sitrep.

- **Local-only by default.** The confirmation dialog identifies the local task, its configured
  task source, the upstream destination, and the consequence. The option to close the upstream
  item always starts unchecked, even if source-wide automatic completion write-back is enabled.
  Deleting without checking that option deletes only the local backlog task and never contacts
  the upstream tracker. Bulk delete in the Backlog column also stays local-only and leaves
  linked source items open.
- **Explicit one-time authorization.** Checking the option authorizes one close/resolve action
  for that task only. The upstream item is closed or resolved, never deleted. Source-wide
  automatic write-back settings neither silently opt a task in nor block an explicitly chosen
  one-time close when the provider and credentials support it.
- **Optional free-text reason.** Entering a reason posts it as a comment on the upstream item
  without leaking internal Mission Control task IDs or local paths. Leaving the reason blank
  closes or resolves the item without posting any comment. Completed operation records scrub
  the free-text reason after deletion.
- **Provider-native transitions and read-only sources.**
  - **GitHub Issues** closes the issue first (as *Not planned* by default, or *Completed*), then
    posts the optional comment. Already-closed issues preserve their existing upstream closure,
    still post an operator-supplied reason once (with recoverable status if posting fails or its
    outcome is unknown), and post no comment when the reason is left blank.
  - **Jira** inspects the live issue status and available workflow transitions instead of
    assuming every project has a universal `Done` transition. Already-closed issues keep their
    current Jira status while still recording an operator-supplied reason comment when one is
    entered. For Atlassian CLI (`acli`) sources
    whose version does not enumerate transitions, Mission Control asks for the exact target
    status rather than guessing. Read-only UpstartClaw Jira sources, removed sources, and
    unsupported providers explain why upstream closure is unavailable while still allowing local
    backlog deletion.
- **Failure, unknown outcome, and retry safety.** If closing or commenting fails with a known
  provider refusal, Mission Control keeps the local task in the backlog with a recoverable
  status notice and holds it out of backlog autopilot. Reopening recovery lets you retry only
  the failed step without duplicating an already-posted comment or repeating an
  already-completed close, choose **Delete local task only**, or choose **Keep task** to
  dismiss the recovery notice.
  - **When the outcome is unknown** (the provider timed out or terminated without answering,
    returning HTTP 504), Mission Control cannot confirm whether the upstream write landed.
    Check the upstream item in GitHub or Jira first before retrying:
    - If the write is already visible upstream, use the recovery action that skips repeating
      it: **Delete local task only** when no remaining upstream step is needed, **Post reason &
      delete** when the issue is already closed and only the comment remains, or **Close
      without re-commenting** when the comment already landed and only the close or transition
      remains.
    - If the write did not happen upstream, click **Retry after checking** to run the pending
      step, or **Keep task** to leave the task in your backlog.
  Deduplication (`task_source_seen`) is recorded before deleting the local task so subsequent
  sweeps do not re-import the deleted item, and repeat HTTP requests with the same
  `operationKey` replay idempotently without contacting the provider again.

### Keeping imported backlog tasks updated

Turn **Keep imported backlog tasks updated** on for a source to refresh the tasks it already
filed. It uses the existing sweep schedule, and **Sweep now** performs the same refresh even
when the schedule is paused. Leaving the setting off preserves import-only behavior.

The same task keeps its ID and backlog position. The source can update its title and generated
intent together, mapped priority, and copied labels where the provider offers them. A source
whose kind can relate (GitHub today) also updates **dependencies**: the task's edges that stand
for the source's own items, a `source` edge to an item or a task edge to the task linked to one,
follow the item's blocking links. A new blocker becomes a task edge when a task is linked to it
and a `source` edge otherwise, exactly as on import. Every other edge (a session, a task with no
link to this source, another source's item) is local and never touched. A synced edge that a hand
edit would refuse, most often one that would close a cycle, is refused the same way: the whole
update is held, the task is kept as it is, and the reason is shown beside it until a later sweep
no longer meets it. Repositories, backlog position, and autopilot eligibility remain local.
Source defaults are captured when an item is imported. Editing those defaults applies to
future imports. The item's **parent** (a GitHub sub-issue's parent
issue) is source-owned display data outside every group: each refresh overwrites it from the
source, with no baseline and no review, and it never becomes a dependency. The existing description limit still applies:
GitHub and Jira carry at most 4,000 characters of the issue description into the intent.

A saved import baseline lets Mission Control distinguish a remote change from an operator edit.
When both changed the same fields, the review shows **Local task** and **Source item**.
**Use source** accepts the source's conflicting fields; **Keep local** keeps the local values and
acknowledges that source revision. Another remote edit to those fields can require another review.
Independent, nonconflicting fields can still update. A review that changed while it was open is
refused so an old click cannot overwrite newer work.

**Task source sync review** (`task-source-sync-review`) is on by default (switch it off under
**Settings > Feature flags > Advanced**) and adds the **Sync review** tab for a selected source.
The tab shows the linked backlog count and the items needing attention.
Expand a row to compare the local and source values. Check individual rows or use **Select all**
to select every resolvable review, then choose **Use source** or **Keep local** for the selection.
Refresh errors stay visible and cannot be selected. Each result is checked against the revision
you selected, so a stale review stays unresolved while valid reviews can still finish. The tab
counts only confirmed resolutions and identifies any refusals. If Mission Control cannot confirm
a batch's outcome, it refreshes the review queue and stops sending further batches. Check the
refreshed queue before retrying. The unconfirmed batch may already have applied some changes.

With the flag off, reviews and individual actions appear in the source editor.

For GitHub Issues, the task kind is also eligible for refresh when mapping is on. A label or
rule change can move the task to another kind. If the winning label is removed, the next
matching rule wins, or the task returns to its captured fallback kind. Local kind edits take
the same three-way review path as other synced fields. A rule edit or pause retires existing
kind proposals. Sweep again to review the current kind. Tasks imported before kind mapping
use the source fallback from their first mapping refresh. When a rule then proposes a
different kind and the saved baseline lacks kind, review the proposal before applying it.

A kind change refreshes the workflow when it still matches what import or an earlier kind
update applied. An edited workflow, including **None**, stays in place. The agent follows the
new kind's default only if it still matches the last inherited agent and the task has no model,
effort, or advisor model override. Any of those overrides preserves the current agent, as does a
source-selected or locally changed agent. Older tasks with unknown workflow or agent provenance
retain those selections. The new kind's launch defaults apply to fields that still inherit.

Tasks imported before this feature have no baseline or reliable import-versus-push provenance.
Sweep once, then review each older task before adopting it. A task imported before dependencies
joined the sync has no dependencies baseline: when its local and source blockers already agree
they become the baseline, and otherwise that group alone is flagged for review and never applied.
Newly pushed tasks take only the dependencies group: their title, intent, priority, labels, and kind
were written here and stay local. A push writes no blocking links, so it records an empty
dependencies baseline, in the same transaction as the ledger row and the link, and a blocker added
upstream later is applied without review. A blocker the task already had locally never went out:
it stays local-only and is never read as removed upstream. When `gh` creates the issue but reports
an error, the push records no dependencies baseline and the group falls to the rule above.
Mission Control never writes dependency changes back upstream from this setting. Turning the setting off retains existing baselines and reviews, but
prevents applying them until updates are enabled again.

Refresh reads linked issues independently of the discovery filter, including closed GitHub issues
or Jira items outside the source's JQL. Each sweep checks at most 25 eligible tasks, oldest checked
first, separately from its new-task cap. Large backlogs therefore take several sweeps. GitHub reads
the linked issue URL; Jira queries validated keys on the same site, using the source's selected
query method. The UpstartClaw method can perform an additional read-only agent query for these
linked items. Failures and inaccessible items are shown alongside the task, and retried on later
sweeps. A moved issue identity or changed Jira site is reported rather than substituted silently.

Started, assigned and provisioned tasks are not rewritten, including tasks with recorded work
history that were later returned to the backlog. Deletion suppression remains in the seen ledger.
Several backlog tasks linked to the same source item are reported as ambiguous; remove the
unwanted copies before refreshing. Neither a missing result nor a remote closure deletes or
completes a task here. Sync is content refresh, not remote-status mirroring, and it never injects
new instructions into a running agent.

[Writing back](#writing-back-to-the-source) is separate: its optional notices and resolution
publish task progress upstream. Enabling inbound updates enables none of those switches.


### Optional scout reports from other work

Any registered session can publish scout reports when the operator requests them, including
ship, plan, pipeline, chat, bugfix, and taskless sessions. Call `submit_scout_artifacts` once
per report with a distinct `docs/reports/<slug>/report.html` path and optional title. Repeating
a directory returns its immutable archive; revisions need a new slug. Publishing changes
neither task kind nor completion state. Scout completion checks at least one complete report
and every explicit submission in the episode. Other task kinds keep their completion rules,
while checkout cleanup preserves their explicitly submitted reports. The session’s Scouts
tab and the archive reader’s source-session filter show the related reports.

### Local plan inputs and publication

All managed task launches and live assignments identify both repository `docs/plans/` and each
attached repository's local plan store. Structured `planInputs` pin repository key, plan UUID,
revision and Markdown filenames, independently of the concise human objective. Backlog edits,
restart and retries retain these inputs. The daemon checks scope, publication and exact bytes
before checkout changes and again before prompt delivery; missing or corrupt input is a blocker.

A local plan-only task uses final bundle approval and applicable review-only workflow validation,
then publishes an exact artifact receipt without a PR. Its phases carry a distinct plan
publication prerequisite plus direct implementation task merge dependencies. Artifact publication
never satisfies those ordinary edges. Repository plans and mixed code-and-plan sources continue
using their ordinary planning-task merge dependency. See [managed plans](managed-plans.md) for
the versioned tool contract, validation compatibility, retention and recovery.

### Change a pinned plan revision

In a backlog task's Dependencies section, choose **Change pinned revision**, enter the exact plan ID, revision,
and comma-separated Markdown filenames, then choose **Preview revision change**. The preview
shows the old and new pins and the prerequisites it will remove, add, and retain. Save applies
the input and originating prerequisite together; Cancel revision change leaves them untouched.
Save any separate dependency edits before using this action.
Dependency editing stays disabled while the revision editor is open; cancel the revision change
to edit prerequisites separately.
Dispatch availability follows the validated preview's prerequisites. **Dispatch now** saves the
selected pin and prerequisites before requesting launch.

Only the superseded pin's prerequisites are removed. An origin still required by another pin
stays, as do unrelated implementation dependencies and recorded merge evidence. A completed
replacement origin can be added only with merge proof for the exact saved work episode.
Missing files, revisions from another repository, stale previews, and invalid dependencies
are refused without saving either half. No newer revision is selected automatically.

The MCP **update_task** tool accepts the same action as
`planInputChange: { from, to, expectedUpdatedAt? }`, where both inputs contain
`repoKey`, `planId`, `revision`, and `files`. Use `previewOnly: true` to inspect
`before` and `after` without writing, then repeat with `previewOnly: false` to save.
The optional timestamp binds the preview to the task configuration you read.
MCP `update_task` also accepts explicit `planInputs` and `dependencies` array edits, the raw
atomic edit the dashboard endpoint supports. MCP requests remain authenticated and use existing
task, repository, and dependency validation. Do not combine those arrays with `planInputChange`.
Omitted fields keep their saved values.
