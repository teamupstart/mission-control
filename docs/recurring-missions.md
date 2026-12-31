# Recurring missions

A **recurring mission** is a durable template that files an ordinary backlog task on a
cadence: "audit dependencies every Monday at 8am". It is deliberately not a
[task source](dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog) - a source reads an *external*
system and dedupes against what it has already seen, where a schedule is internal state
whose identity is the pair `(schedule, instant)`.

Open **Missions** from the topbar button of the same name, beside Dispatch. The
button carries an attention badge when any enabled schedule needs you (a failed run, an
invalid repo, an overdue instant, a stuck reservation - all derived on the daemon, never in
the browser). The catalog is a wide operator overlay, not a settings category, and it owns
Escape like every other overlay; there is **no keyboard shortcut** for it in V1.

The overlay has three screens:

- **Missions** - a rail to search and filter (All / Healthy / Paused / Attention) the live
  list, and beside it one mission's detail: what it does (its name, its cadence as a
  sentence, and the task every run files), its **spine**, and a Configuration disclosure
  holding the exact stored cron, time zone, policies and task defaults. The detail header
  carries Pause/Resume, Edit, **Archive** and **Delete** in every state, paused, needing
  attention or unreadable included; the foot carries **Run now** (requests a manual
  occurrence, paused or not; it files a backlog task only when the schedule's policies and
  safety checks allow, and it never runs an agent). Each rail row also has its own Archive
  action, shown on hover, on keyboard focus and on the selected row. The **Archived** button
  at the foot of the rail lists archived missions, with a count; see
  [Archive, unarchive and delete](#archive-unarchive-and-delete).
- **Create / edit** - a configuration form (not a compose surface) in five groups: the task
  template, the cadence and time zone, laptop availability, the overlap, missed-run and
  completion guardrails, and preview-and-enable. The template's **After work** names the
  [Workflow](workflows.md) that runs when each generated task finishes, and rests on *None* -
  see [the after-work handoff](#the-after-work-handoff) below. The template's **Agent** may be left on *Inherit*, which
  takes the [task kind's agent](models.md#task-kinds) as each run fires rather than pinning a
  harness here - so repointing that kind moves a mission written months earlier. An inheriting
  mission cannot pin a Model (a model id belongs to one harness) and its Effort offers only the
  levels every harness has, since the one it will get is not known until the run. Readable presets (daily / weekdays / weekly / monthly)
  and an Advanced cron mode both resolve to the same validated five-field expression. The
  preview rail lists the next 10-50 occurrences with local time, UTC and DST shifts, plus a
  non-mutating standby simulation: give it a sleep window and it shows what the missed-run
  policy would do with every instant that came due while the laptop was off. Two explicit
  buttons: **Save paused** stores the configuration without starting the clock, and **Save &
  enable** re-previews the exact definition before enabling it, so a stale preview can never
  enable changed data.
- **Run history** - the spine on its own, for a generated task's deep link into a mission the
  live catalog no longer lists because it was archived. History survives archive. When the
  mission was **deleted**, the link opens a plain "This mission was deleted." state instead.

### Creating missions from a session through MCP

Ask a session, for example: "Create a recurring mission to audit dependencies every
Monday at 8am America/New_York in this repository."

The MCP server exposes five tools:

- `preview_schedule`: validate the definition and show future instants without saving.
- `create_schedule`: save the mission, enabled by default; `enabled: false` saves paused.
- `list_schedules`: read the live catalog, including paused missions, templates, health and
  next run times. Check this before retrying a create whose response was lost.
- `set_schedule_enabled`: pause (`enabled: false`) or resume (`enabled: true`) one live
  mission by `scheduleId`. Resuming starts from now and owes nothing for the pause.
- `archive_schedule`: archive one mission by `scheduleId`, keeping its history.

Permanent deletion has no MCP tool. It cannot be undone, so it stays an operator action in
the Missions dashboard, behind its confirmation. Unarchive is dashboard-only too. Editing a
mission's definition is dashboard-only for every session except [Copilot](copilot.md#acting-for-you),
whose server also offers `update_schedule`: it sends the whole definition to the same update route
the editor uses, as a new revision. The daemon enforces this: its MCP edit route refuses any caller
but Copilot's own live session.

For example, preview and then create with this definition:

```json
{
  "name": "Weekly dependency audit",
  "expression": "0 8 * * 1",
  "timezone": "America/New_York",
  "completionPolicy": "auto-on-conclusion",
  "template": {
    "title": "Audit dependencies",
    "intent": "Audit this repository's dependencies and report actionable findings."
  }
}
```

`template.repoRoot` defaults to the MCP process's current checkout and is canonicalized by
Mission Control to the repository root. Supply an absolute checkout path to target another
repository. The template accepts the existing kind, agent, model, effort, priority, labels
and workflow settings. Omitted agent inherits the kind default; omitted workflow means None.
The default policies are `skip-active`, `coalesce-latest` and `manual` completion. Choose
`auto-on-conclusion` explicitly for a mission whose settled runs may have nothing to merge.

Creation returns the saved schedule id, canonical definition and `nextRunAt`. It does not
launch an agent. Due runs enter the backlog and remain subject to Foreman's usual launch
controls. The existing one-hour minimum interval, five-field cron, time-zone validation,
catch-up and overlap rules all apply. Pause, resume and archive in **Missions** or through
the tools above. Edit, unarchive and delete only in **Missions**.
An older daemon requires an update or restart before
these tools work.

### Archive, unarchive and delete

There are two ways to retire a mission, and both are confirmed in the same dialog whether you
started from the rail or from the detail header:

- **Archive** stops the clock and moves the mission to **Archived**. Nothing is removed: its
  revisions and run history stay, and its generated tasks still deep-link to that history.
  An archived mission cannot be edited or run.
- **Unarchive**, from an archived mission's detail, returns it to the live list **paused**.
  Archive cleared whatever state it had, and a mission coming back must not start filing work
  until you press Resume, which starts the clock from the resume instant.
- **Delete** is permanent and works on a live or an archived mission. It removes the mission,
  its revisions and its run history, and the clock stops. The tasks it already filed are not
  touched: they keep their status, their worktrees and their provenance chip, and their deep
  link into the mission opens a "This mission was deleted." state.

One part of the ledger outlives a delete. A run whose task still exists keeps its occurrence
row and the revision it was filed under, because the
[completion policy](#when-a-run-finishes-but-its-task-does-not) that task was filed with is
read through exactly that pair. Removing them would silently turn an `auto-on-conclusion` run
into a manual one. That holds for finished tasks too: a failed or cancelled task can be
rescheduled, and a `done` task that Foreman concluded from idleness can reopen. Only runs
whose task was deleted, or that never produced one, are removed. The kept rows are unreachable
once the mission is gone: history and the catalog both start from the mission itself.

A delete is safe against a run being filed at the same moment. It takes the same per-mission
lock the scheduler and Run now hold while they decide, claim and file a task, so a run already
in progress finishes first and its task survives the delete as an ordinary filed task. A tick
that read the mission as due re-reads it after the delete and files nothing, and the claim
transaction itself refuses a mission that no longer exists. A queued tick always acts on the
mission as it re-read it, so an archive, unarchive and resume in the meantime cannot file a
run for an instant before the resume. Unarchive takes the same lock, so a run that archive
caught mid-filing is cancelled before the mission comes back.

Delete answers only the operator. A request that carries an agent's marks (the daemon token, a
signed agent credential, an agent-labelled operation or another origin's page) is refused with
403, the same test that guards the operator's inbox controls.

### The spine

A mission's detail is arranged around **one time axis**, read downward: what has run, where
nothing did, `NOW`, and what is coming. It is composed from reads that already existed - the
paginated occurrence history (fetched on demand, never polled) and the preview enumeration -
so no new daemon route backs it.

Past occurrences carry their real outcome, delay, trigger and generated task, and expand in
place into the immutable audit of every field the ledger persisted. Future instants are a
quiet ladder of dates with only the next one speaking; DST transitions and collisions with
another enabled mission stay flagged. A **paused, archived or unreadable** mission draws no
future at all - the axis stops with the reason, because showing instants a mission will not
act on is the one thing this surface exists not to do.

A generated-task deep link seeks directly to its occurrence and also loads the newest
history page. When those ranges do not yet meet, the axis shows the unloaded interval and
offers **Load missing history** until the ranges connect. Live missions stay in catalog
detail; only an archived mission uses the standalone history screen. Schedule upserts reset
this history window from the server, so large catch-ups and recovered occurrences cannot
leave stale pagination boundaries behind.

Where an instant sat unclaimed, **the rail breaks**: a dashed segment carrying the real
duration and, inside it, the instants the ledger itself says were folded away. A gap is drawn
from persisted columns only (`scheduled_for`, `claimed_at`, `covered_by_id`); nothing infers
whether the machine was asleep, off, or merely stopped, because the database does not record
which. Small mechanical delays do not break the rail - a break is a much louder claim than a
"late" chip, and it is spent only on a window past every delay the local claim path produces.
Throughout, the schedule's own wall clock is the primary reading and UTC is the audit line
beneath it.

Generated tasks carry their origin across the operator task surfaces: a provenance chip or
compact glyph on the Board backlog card, the Sitrep backlog and recent outcomes, the Dispatch
editor (read-only - the provenance is immutable and never part of a task update), and, once a
task is bound to a session, on the session detail, the console detail, the board tile, and the rail. The
mark or its tooltip identifies the schedule (by name while it remains in the live catalog,
otherwise by ID) and scheduled time, and every mark deep-links to that run's history.

Under the screens sits the scheduler - a self-rescheduling loop that accounts for every
crossed instant exactly once, applies the missed-run and overlap policies, recovers both
crash windows around task creation, and files backlog tasks and nothing else - and a
validated localhost HTTP surface:

```text
GET  /api/schedules                        the live catalog
POST /api/schedules/preview                enumerate a cadence, writing nothing
POST /api/schedules                        create (save paused or enabled)
POST /api/schedules/:id/update             apply an edit as a new revision
POST /api/schedules/:id/set-enabled        pause or resume
POST /api/schedules/:id/run-now            request a manual occurrence, paused or not
POST /api/schedules/:id/archive            retire it, keeping its history
GET  /api/schedules/archived               archived missions, newest archive first (on demand)
POST /api/schedules/:id/unarchive          return an archived mission to the catalog, paused
POST /api/schedules/:id/delete             delete permanently; body must be {"confirm": true}
GET  /api/schedules/:id/occurrences        paginated run history (includes archived schedules;
                                           404 once the mission is deleted)
```

Every mutation is validated by a shared zod schema and preview accepts the exact save
definition, so the browser cannot preview a cadence the save route would refuse. The catalog
is **live over the existing SSE stream** - a top-level `schedules` collection in the
snapshot, plus `schedule_upsert` / `schedule_remove` events - so it never polls; occurrence
history is the one page-oriented read, fetched on demand. Archiving and deleting both emit a
removal from the live catalog *after* the durable write (deleting an archived mission emits it
too, so every open panel refreshes its Archived list), and the archived schedule stays
reachable through its history route so a generated task can still deep-link to it. The
archived list is the other on-demand read. The MCP aliases under `/mcp/schedules/:id/`
(`set-enabled`, `archive`) share these handlers and require the MCP token. The plan is
[`docs/plans/recurring-missions/plan.md`](plans/recurring-missions/plan.md); a
sleep/wake dogfood checklist is in
[`docs/runbooks/recurring-missions-standby.md`](runbooks/recurring-missions-standby.md).

Three decisions are worth knowing now, because everything later is built on them:

- **A due instant creates a backlog task and stops there.** No schedule path will dispatch,
  cut a worktree, or type into a pane. If [Foreman](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet)
  later picks the task up, the existing allowlist, dependency, capacity and pane-safety
  gates remain the only autonomous route to execution. The completion policy below does not
  soften this: it lets Foreman close a task Foreman was already running, and no schedule path
  gains a way to start one.
- **The guarantee is durable catch-up, not wall-clock.** The cadence lives in SQLite rather
  than in a timer, so a restart or a closed laptop loses no due instant - but no work runs
  while the machine is asleep, and the task is created *late* when it wakes. The catalog
  will show that delay rather than rounding it off. A real wall-clock guarantee needs an
  always-on host, which is a separate project.
- **One hour is the minimum interval, and seconds are not expressible.** Cadences are five
  cron fields; six-field seconds syntax is refused rather than parsed, and an expression
  whose runs come closer than an hour apart is refused with the cadence it would have had.
  A mistyped field should not be able to file 1,440 agent tasks in a day.

Time is calculated in exactly one place, `src/server/schedules/recurrence.ts`, which is the
only consumer of `cron-parser`. DST behaviour is pinned by fixtures against both US
transitions, Europe/London, and a southern-hemisphere zone, so a dependency upgrade that
moves somebody's 2am mission fails the suite instead.

### What the scheduler does when you were away

Every instant the cadence crossed is enumerated from a cursor kept in SQLite, and each one
gets exactly one durable outcome - it never matters how the machine came to be late, only
what the ledger still owes. Which of them create work is the mission's **missed-run
policy**:

| Policy | A fortnight of daily runs becomes |
|---|---|
| **Coalesce to latest** (default) | one task, for the most recent instant; the other thirteen are recorded as `coalesced`, each naming the run that stood in for it |
| **Create all** | one task per instant, capped at the newest 50 per catch-up - the cap bounds *tasks*, not history, so instants past it are still recorded |
| **Skip** | no task; every crossed instant is recorded as skipped |

Then the **overlap policy** asks whether this mission's previous work is still in flight -
a task in `backlog`, `dispatching`, `running` or `hibernated`. **Skip if active** (the default) records
`skipped_overlap` and names the task in the way; **Allow** files regardless. A run that
`failed` never blocks: a mission whose last run went wrong still runs tomorrow.

### The after-work handoff

A mission's template names the **Workflow** that runs when the task a run files is finished,
and it rests on **None**: nothing runs after the task unless the mission says so.

That is deliberately not what an ordinary dispatch does. Dispatch may leave the field on
*Dispatch default* and inherit whatever the kind's row under `Settings -> Tasks -> Dispatch
defaults` currently names, resolved when the task is created. A recurring mission fires
unattended, on a cadence, for as long as it is enabled - so inheriting would mean a default
chosen in Settings today silently arming a review over a mission written months ago, on every run, with nobody watching. A mission states its
own answer instead, and the daemon passes it to task creation explicitly so `null` reaches it
as "no Workflow" rather than as an omission.

Three consequences worth knowing:

- **A mission stored before this field existed reads as None.** So does a `POST /api/schedules`
  that never mentions `template.workflowId`. The absent key says its author was never asked,
  and no run should arm a Workflow nobody picked.
- **A kind with no diff cannot arm one.** Scout and Plan set out to produce no delivered
  change, so the control stands down and the saved template holds `null` - a change-review over
  a task that never planned a diff reviews an empty one. Switching the kind back hands the
  previous choice straight back.
- **An archived Workflow is kept, not erased.** A mission naming a Workflow the library no
  longer publishes still shows it in the editor and on its detail, so the next save cannot
  silently convert it into "no handoff". A run that fires meanwhile finishes without one.
- **A Workflow that never existed is refused.** Saving a mission with an unknown workflow id is
  refused with the reason beside **After work**. The Workflow a mission already names may be gone.
  A [Workflows V2](workflows-v2.md) workflow is named by its id like any other.

### Chat missions

Choose **chat** as the task kind when each run should open a conversation rather than deliver
a change, so nothing reviews it afterwards. A chat has no diff, so the After work control stands
down and the template saves no Workflow. Each run files a chat into the backlog, and Foreman
launches it in a fresh session with the mission's intent as the opening message. It is never
handed to an agent that is already running, because the opener starts a new conversation.

Foreman never ships a chat, so the [completion policy](#when-a-run-finishes-but-its-task-does-not)
decides when a run ends. Under **Leave it open**, the chat stays open for you to continue, and with the
default `skip-active` overlap policy the next run is skipped until you choose **Complete**. Under
**Complete the task automatically**, the run completes once Foreman sees the agent has answered,
unless the chat has a tracked pull request. In that case the session stays open, including after
the pull request is merged or closed, and you can choose **Complete** when the conversation is over.
Only a mission files a chat into the backlog. A chat you dispatch yourself still launches immediately,
and a mission-filed chat cannot be returned to the backlog from its session.

### When a run finishes but its task does not

`skip-active` asks whether the previous task is still in flight, and it takes the task's
word for it. That is a problem for exactly the missions this feature is for, because every
route a task has to `done` without a person reads a **merged pull request** - and a run with
nothing to ship never opens one. Sweep the inbox and find it empty; audit the dependencies
and find them fine; write the report and submit it. The work is over, the task is still
`running`, and from then on every occurrence is recorded as `skipped_overlap` naming a task
that stopped doing anything weeks ago. Nothing errors. The mission simply never runs again,
and the catalog goes on calling it healthy.

The **completion policy** closes that:

| Policy | What ends a generated task |
|---|---|
| **Complete the task automatically** (`auto-on-conclusion`) | Foreman's own settled verdict may conclude it, as well as a merge or you |
| **Leave it open** (`manual`) | a merged pull request, or you - the only behaviour before this existed |

"Foreman concluded the run" means one of exactly two of its recorded wrap-up outcomes:
`empty` (the session changed nothing, so there is nothing to commit, push or open a pull
request for) and `retired` (consumed with no wrap-up action - a scout report, a review-only
artifact, another non-shipping settled turn). A `held` verdict is Foreman saying the work is
*unfinished*; `verification_failed` means no model judged it at all; `asked`,
`workflow_claimed` and `direct_handoff` all mean shipping is still under way and the merge
paths still own the completion. None of those conclude anything. The list lives in
`foremanConcludedMission` (`src/shared/schedules.ts`), beside the policy it serves.

Four properties worth knowing:

- **The completion is terminal, and the agent is closed with it.** The task going `done` and
  its session being finished with are one boundary, not two events that happen to follow each
  other. A concluded run's session is asked to stop, it leaves through the same eviction every
  other session leaves by, and it is out of the active-session list within four minutes of the
  completion time on the row. Nothing Mission Control would deliver reaches it in the meantime,
  a prompt typed straight into its pane is normally refused before it starts a turn, and a later
  prompt cannot reopen the task. The pane refusal has stated exceptions - it fails open, and an
  agent whose hooks are not installed never asks - in which case the turn starts and is cut
  short instead. See [when a concluded run's agent goes](#when-a-concluded-runs-agent-goes).
- **The policy that applies is the one the run was filed under.** It is read from the
  immutable revision the occurrence names, not from the schedule's current row, so editing
  or archiving a mission cannot retroactively conclude work already in flight.
- **A run that did open a pull request still names it.** The url is written to the task's
  `outcomeUrl`; its `outcome` text stays Foreman's own sentence, so the row says both what
  concluded it and what it produced. This is the only chance to record either, because
  `completableByMerge` excludes `done`: once the guardrail lands the row, the merge
  reconciler will never revisit it. The `empty` case has no pull request by construction,
  which is the case the guardrail exists for.
- **New missions default to automatic; everything already stored stays manual.** The wire
  default on `POST /api/schedules` is `manual`, so a caller written before this field existed
  keeps saving the behaviour it was written for, and no mission an operator already owns
  changes what it does. The editor's *new mission* default is the other one, because a
  mission written today is one whose cadence is the whole point.

### When a concluded run's agent goes

Completing the task used to be the whole of it, and the agent was left running. For a mission
on an hourly cadence that compounds quickly: the session keeps its runtime and its whole
context, it still counts against the fleet, and it is still promptable - so a follow-up typed
half an hour later reopened a run the operator had already watched finish, on a session that
had outlived its own next occurrence.

So the completion writes a **closure** the daemon owes that session, and keeps it until the
session is actually gone:

- The guarantee is **four minutes from the completion time on the task row** - not from when
  the daemon got around to it - and the session is out of the active-session list by then. An
  exited row may remain in the SDK history; no live session does.
- The deadline is absolute. Enforcement can be delayed while the daemon is stopped or
  restarting, or the host is asleep. Recovery retains the original deadline and escalates
  overdue cleanup without granting another four-minute window. It first waits for a completed
  discovery sweep, because a missing session cannot be confirmed gone until the process table
  has been read.
- A stop that was *serviced* is not a session that has *left*. The closure clears only once the
  daemon has observed the session leave, through the same eviction path every other session
  leaves by. Anything short of that is retried.
- **The teardown starts in the request that concluded the run.** Not on a later sweep: the
  agent is asked to stop, and a pane is destroyed, before Foreman's own call returns. So there
  is no interval in which the run is over, the card is still up, and nothing has begun closing
  it - which is the interval the reported failure lived in.
- **A late prompt is refused before it starts a turn.** Refusing delivery covers everything
  Mission Control would send, and that is not everything that can happen: type into the pane
  yourself and none of it applies - which is exactly how a concluded run once took a prompt
  half an hour later and finished another whole generation. So the agent is asked. Claude runs
  a `UserPromptSubmit` hook before it processes anything, and for a session with a closure
  still owed the daemon answers with a refusal: the prompt is not processed, no generation
  opens, and you are told why at your own terminal. The keystrokes landed - nothing can
  un-type them - but no turn begins.
- **That refusal is narrow and fails open.** Only a session the durable closure ledger says is
  owed a close is ever refused, and only `UserPromptSubmit`. A daemon that is down, slow, or
  answers anything unexpected lets the prompt through exactly as before, because every failure
  path returns "carry on" rather than needing to remember to.
- **A turn that starts anyway is still cut short.** Where a pane outlives its first kill - a
  multiplexer that refuses, a driver on its way down, an agent whose hooks are not installed -
  an agent that starts working brings its closure forward to now rather than waiting for the
  next attempt, and the generation does not complete. On the SDK path none of this arises:
  there is no pane, this daemon's own routes are the only way in, and they refuse.
- **A stop that never answers is given up on.** Asking a driver to stop waits for it to go all
  the way down, and a wedged one never answers at all. Each attempt therefore has a bound: past
  it the daemon stops waiting, records the attempt as refused, and carries on to the decision
  below. Outstanding sessions are attempted independently, so several stuck drivers cannot
  consume one another's four-minute budgets.
- **Asking is not the last resort.** A multiplexer can refuse a kill, and a driver can accept a
  stop and then not go. Three minutes in, the daemon stops asking and retires the session
  itself - through that same eviction, so the card leaves and everything keyed on it settles
  normally, inside the four minutes. Retirement is persisted before eviction. Discovery cannot
  cancel it or readopt the surviving process after restart. Removing a session does not prove
  its runtime stopped: cleanup keeps retrying and the task says **agent cleanup is still
  unconfirmed** until terminal discovery or the SDK supervisor confirms shutdown. The task
  stays `done` throughout.
- It is durable, so **an interrupted or restarted daemon resumes it** - and acts only after its
  first completed discovery sweep, because until the process table has been read a missing
  session has not been observed to be gone. The completion and the closure it owes are written
  in one transaction, so there is no instant at which a run is finished and nothing records
  that its agent still needs closing.
- **A concluded SDK run is never resumed.** Startup retires its saved session through normal
  eviction without launching a driver or sending a restart continuation, even if its history
  row still records an interrupted turn.
- **While a closure is outstanding it is visible.** The task stays `done` and its row says
  automatic cleanup is retrying and why - including the quiet case, where nothing errored and
  the agent simply did not go - rather than the daemon calling a live agent closed.
- **Final completion returns task-owned worktrees.** After the session is confirmed gone,
  required archives are captured and owned worktrees are reset and returned. Uncertain process
  ownership, archive failure or provider refusal retains the resources for retry or manual
  reconciliation. See [task worktree return and retention](worktrees-and-checks.md#task-worktree-retention).

None of it applies to a mission left on **manual**: nothing concluded the run, so nothing is
owed, and the session is yours until you close it.

Two more properties, both deliberate:

- **Pausing accrues no debt.** A resumed mission starts from the resume instant, not from
  the one it was parked on, so a month off does not wake up owing thirty runs.
- **A crash cannot lose or duplicate a run.** The reservation and the id of the task it is
  going to create are written in one transaction *before* the task exists, so a daemon that
  dies mid-run either finds the task already filed (and just closes the ledger) or files it
  on the id it reserved. Neither path can produce a second task.
