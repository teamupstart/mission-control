# Achievements (preview)

Achievements give Mission Control users goals to reach by using the app. Each one either teaches a
feature (a locked achievement always says how to unlock it) or rewards a real outcome, such as a
merged pull request. Together they raise the user's Mission Control level from 0 to 4.

Achievements are behind the `achievements` preview flag in Settings > Feature flags. This release
ships the tracker, the catalogue, storage and a read API. Nothing is drawn in the dashboard yet:
no title-bar glyph, page or celebration.

## The catalogue

The catalogue is built in and fixed: `src/shared/achievements.ts` holds every achievement, ladder
and level, and both the daemon and the dashboard read it. It grows only in later releases. There
are no user-made, plugin or secret achievements, and no streaks or other time-based ones.

| Group | What it holds |
| --- | --- |
| First time per task kind | 8 one-offs, one per task kind: First ship, First fix, First plan, First scout, First chat, First document, First resident and First pipeline. |
| Discovery | 23 one-offs, each teaching one feature, such as Line by line (send a line comment from the files viewer). |
| Ladders | 6 counts of real outcomes, each with tiers that are unlocks of their own: PRs shipped, Tasks completed, Plans approved, Questions answered, Ensembles run and Repositories shipped to. |
| Craft | 8 one-offs that reward good practice. None penalises an agent for asking a question. |

That is 39 one-offs and 36 ladder tiers, 75 unlocks in all. Achievement ids, ladder ids and the
unlock keys built from them (`line-by-line`, `prs-shipped:250`) are stored on the user's machine,
so they are never renamed or reused.

An achievement whose feature is not offered is hidden while it is unavailable, and no level
depends on it: First pipeline appears only while the pipeline integration is offered. Progress
made meanwhile still counts when it appears. The voice achievements (Call sign and Speak up) are
always shown; while Voice addressing is off, their how-to says to turn it on first.

## Levels

Level 0 is everyone's start. Levels 1 to 4 line up with Steve Yegge's levels 5 to 8, the four about
coding agents. A level is earned when every one of its gating achievements is unlocked, and levels
are earned in order.

| Level | Name | Yegge | Gating achievements |
| --- | --- | --- | --- |
| 0 | Newcomer | Below level 5 | None |
| 1 | Solo | 5: one CLI agent, YOLO | First ship |
| 2 | Squad | 6: about 3 to 5 agents in parallel | Three at once, PRs shipped tier 50, On the calendar |
| 3 | Fleet | 7: 10 or more agents, managed by hand | Ten at once, PRs shipped tier 250, Standing orders |
| 4 | Orchestrator | 8: building your own orchestrator | Command deck, Your own resident, Workflow author |

## What counts

- **Outcomes** count however they came about: a task an automation dispatched counts like one you
  dispatched. A pull request counts once it merges, and only when a Mission Control session opened
  it. One a session opened without a task counts toward PRs shipped and Repositories shipped to,
  but toward no first-time achievement, since those name a task kind.
- **"You did it"** applies only where an existing record names who acted, such as a review the
  record says you resolved. Foreman and standing approvals acting for you do not count there.
  `isAchievementOperator` in `src/server/achievements/actors.ts` is that one test.
  Plans approved is one: a plan a standing approval approved for you earns First plan, which asks
  only that a plan task's plan was approved, but never a Plans approved tier.
- **A tour's own work never counts.** Tasks a guided tour creates carry the `tour-demo` label, and
  every source excludes them and their sessions. The tracker remembers a tour's sessions in
  `achievement_meta` (`tour_sessions`), so a question a tour asked stays excluded after its task is
  deleted.
- **A demo daemon tracks nothing.** One started with `MISSION_DEMO_SCENARIO_DIR` writes no
  achievement rows at all.
- **Unlocks are permanent.** A reverted pull request, a deleted task or pruned history leaves an
  unlock in place, and a ladder's stored value never moves backwards.

This release tracks the first-time achievements, the ladders and the live-only achievements
below. The record-backed discovery and craft achievements are listed but do not unlock yet.

## Turning it on

The first time the flag is on, every achievement derivable from existing records unlocks at once,
quietly, as one backfill batch. Each achievement is marked in the catalogue as backfill (it can
unlock from past records) or live (it counts only from the day achievements are first turned on,
because no record of its history exists). That day is stored as `first_enabled_at`.

Backfill runs once per source. A source added in a later release backfills on its own the first
time the flag is on after it ships, into its own batch. A backfill that finds nothing records no
batch. After backfill the tracker follows each source live.

While the flag is off the tracker is stopped and nothing is written. Turning it back on catches up
from the records, as live unlocks. A start that fails part-way (a busy database, say) leaves the tracker
stopped, and the next flag change or daemon start tries again. An evaluation pass that fails keeps
what it was given and is retried by the next one.

## Live achievements

These count only from the day achievements are first turned on (`first_enabled_at`), because no
record of their history exists. None of them backfills, and none appears in the backfill summary
as earned. Their sources are in `src/server/achievements/sources/live.ts`; the hook points that
see each moment announce it through `src/server/achievements/signals.ts`, which costs nothing while
the tracker is not listening.

| Achievement | What counts |
| --- | --- |
| Three at once, Ten at once | Three (or ten) sessions in the `working` state at the same moment, however they were dispatched. "The same moment" is the registry's own state: the unlock is checked on every session change, with no minimum duration. A tour's own sessions never count. |
| Command deck | At one moment: ten sessions working, a live session holding an approved session-control grant, and a resident session running (any resident, not only your own). |
| Tour guide | A guided tour finished on its last step. Exit, Escape or closing the page is not finishing. |
| Shelved for later | A task that waited in the backlog is dispatched, or handed to an agent, by anyone, and its launch reaches the agent. A launch that fails earns nothing. A task created and dispatched in one go never waited, and a retry of a failed launch is not a dispatch from the backlog. |
| Unstuck | You dismiss a Stuck row in the inbox or choose Remind me later on it. |
| Call sign | You set a call sign on the dispatch form or a task's edit. The call sign a dispatch allocates on its own, an MCP caller and a request Foreman declares as its own do not count. |
| Line by line | You send a line comment from the files viewer (the comment composer's Send). |
| Second opinion | You send one of Foreman's drafted answers. Dismissing the draft sends nothing. |
| Away and back | The dashboard claims a non-empty "While you were away" digest after you return. |
| Equipped | A skill goes from off to on in the skills settings (the skill's own switch, or the master switch with skills on under it). |
| Lesson learned | You approve at least one memory in the proposal review of a memory retro you asked for: one typed into a session (a review that session raises afterwards), or one filed as its own task. Skipping every memory, dismissing the form, or Foreman answering it does not count. A resident's retro proposes instruction changes, not memories, and is not one. |
| Standing orders, autopilot path | Foreman's backlog autopilot dispatches (or hands to an agent) a task that opted into the autopilot, and that task's pull request merges. The dispatch is remembered as a marker in `achievement_meta`, never shown in the view. The recurring-mission path backfills. |
| Green first time | CI passes on a pull request's first push: the first head the pull request poller saw settled green before the head moved. |
| Back to green | CI failed on a pull request at some point, then passed again, and the pull request merged with it passing. A merge over failing or still-running checks does not count. |
| Clean bill | The Inspector's first review of a pull request raised nothing. |
| Not a nit | An Inspector review completed and the pull request carries no Inspector comment at all, from any round. |

"You" means the request carried none of the marks of an agent (`achievementOperatorRequest` in
`src/server/achievements/requests.ts`): no agent token or credential, no session acting through
session control, no `/mcp/*` route, and no operation Foreman declared as its own.

**CI and Inspector craft count only pull requests created after achievements were first turned
on**, judged by the pull request's creation time on GitHub, not by when the daemon first saw it.
GitHub keeps no CI history to read back, so each observation is recorded as it happens, in
`achievement_pr_observations`: the pull request poller reports each session pull request's head
and rolled-up checks, and the Inspector reports each completed review round. A pull request first
seen after its first push already moved on cannot earn Green first time, and an Inspector review
recorded before the poller dated the pull request counts once it does.

### The tour window

While a guided tour runs in any dashboard window, no hands-on achievement unlocks except Tour
guide, and no celebration plays in any window. Ladders and outcomes of your real work still count
meanwhile, including a real question you answer, because that work was not done inside the tour;
the tour's own work, labelled `tour-demo`, never counts at all.

Whether a tour is running is known only to the dashboard running it, so each tour tells the daemon
(`POST /api/achievements/tour`, `{ tourId, runId, state }`). Each opening has a random `runId`, so
two dashboards, even running the same tour, are told apart. The daemon keeps the active runs in
memory (`src/server/achievements/tour-window.ts`): `started` adds or refreshes a run, `finished`
or `exited` removes that run only, and a run with no signal for 10 minutes expires. While a tour
runs, its dashboard sends `started` again every 2 minutes and after every reconnect of the event
stream, so a daemon restart mid-tour reopens the window within one interval; a restart otherwise
clears every run, so a stuck run cannot block unlocks for long.

The window is daemon-wide: a tour in one dashboard window also stops hands-on unlocks from
another, and it stays open until the last running tour leaves. The tracker drops every hands-on
key (`handsOn` in the catalogue) at the moment it is reported while the window is open, from any
source. The view's `tourActive` reports the window, and the `achievements` event is sent when it
opens and when it closes. The window is live only: a later backfill cannot tell that a past record
was made during a tour, and a record-backed source that reads a record made during a tour can
count it on a later read, after the tour has ended.

## The off switch

`UiConfig.achievementsEnabled` (on by default) turns achievements off while the flag stays on.
Tracking carries on quietly: what unlocks meanwhile is held, and turning the switch back on folds
everything held into one batch, shown as one summary. Every flip of the switch is announced to the
dashboards, with the view alone when nothing was held. `UiConfig.achievementsChime` (on by default)
turns the unlock chime off. Neither has a Settings control yet.

## Batches

Every unlock arrives in a batch, and every unlock found in one evaluation pass shares one batch, so
several unlocks earned together are one celebration. A batch is `live`, `backfill`, or `back-on`
(the batches held while the off switch was off, folded together). Each records the level before it
and, when the level rose, the level reached. A batch is waiting to be delivered while its status is
`pending`; one created while the off switch is off is `quiet` until it is merged into a `back-on`
batch.

## The tracker

`src/server/achievements/tracker.ts` is the one evaluator, started with the daemon. Sources live in
`src/server/achievements/sources/`, one list per file, registered in `sources/index.ts`. A source
has a stable id (stored once it has backfilled), the keys and ladders it can report, an optional
`backfill(db)` and an optional live half. The outcome source re-reads its records after a task
reaches done, a review settles, an ensemble or resident run moves, the archive library changes, or
a merge is stamped (`noteAchievementActivity` in `src/server/achievements/activity.ts`, called from
the merge stamps in `src/server/db.ts`). Reads arriving together are coalesced into one pass.

## API and event

`GET /api/achievements` answers the achievements view, and 404 while the flag is off or to any
caller carrying an agent's credentials. The view holds the off switch's state, the level, every
unlock with its time and source (`backfill` or `live`), each ladder's value, the undelivered
batches (oldest first, each with its kind, keys and the level it reached), `firstEnabledAt`, and
`tourActive` (see [the tour window](#the-tour-window)). `POST /api/achievements/tour` is the
dashboard's tour signal, behind the same flag and refused to agents the same way.

Every change emits one `achievements` server event carrying the whole view and the batch that
unlocked, or `null` when only a ladder moved. It is not in the reconnect snapshot: the dashboard's
store (`src/web/achievements/store.ts`) reads the route on every connect and whenever the flag
turns on, and forgets the view when it turns off. A read that stalls gives up after 15 seconds. See
[Event stream](event-stream.md#achievements).

## Privacy and agents

Achievement data stays in the local state database, in five tables that are never pruned and are
not part of a settings snapshot (see [the database guide](sqlite-database.html)). It is never sent
through telemetry: no telemetry catalog entry names achievements, every achievements route is
listed in `ACTION_EXCLUSIONS` (`src/shared/telemetry-sources/action-exclusions.ts`), reads included,
and the dashboard reads the route with a plain request that records no action.

Agents see nothing about achievements in prompts, standing instructions, MCP tools or skills. The
event stream (`/events`) withholds `achievements` events from a caller carrying an agent's marks,
exactly as `GET /api/achievements` refuses it.
The one exception is the `mission_settings` listing, which names the Achievements flag.
`test/achievements-agent-invisibility.test.ts` holds that line.
