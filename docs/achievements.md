# Achievements

Achievements give Mission Control users goals to reach by using the app. Each one either teaches a
feature (a locked achievement always says how to unlock it) or rewards a real outcome, such as a
merged pull request. Together they raise the user's Mission Control level from 0 to 5.

Achievements are on by default, behind the `achievements` flag (stage `default-on`). An
installation that never chose gets them, and one that switched the flag off keeps it off. The
flag is listed under **Advanced** in Settings > Feature flags. Day to day, the **Show
achievements** switch in Settings > Achievements hides them without stopping the tracker (see
[Page and settings](#page-and-settings)). The flag gates the tracker, the catalogue, storage and a
read API, the dashboard's achievements page, its ✦ title-bar glyph, Settings > Achievements, and
the celebrations that greet an unlock (see [Celebrations](#celebrations)).

## The catalogue

The catalogue is built in and fixed: `src/shared/achievements.ts` holds every achievement, ladder
and level, and both the daemon and the dashboard read it. It grows only in later releases. There
are no user-made, plugin or secret achievements, and no streaks or other time-based ones.

| Group | What it holds |
| --- | --- |
| First time per task kind | 8 one-offs, one per task kind: First ship, First fix, First plan, First scout, First chat, First document, First resident and First pipeline. |
| Discovery | 24 one-offs, each teaching one feature, such as Line by line (send a line comment from the files viewer). |
| Ladders | 7 counts of real outcomes, each with tiers that are unlocks of their own: PRs shipped, Tasks completed, Plans approved, Questions answered, Ensembles run, Repositories shipped to and Spoken messages. |
| Craft | 9 one-offs that reward good practice. None penalises an agent for asking a question. |

That is 41 one-offs and 42 ladder tiers, 83 unlocks in all. Achievement ids, ladder ids and the
unlock keys built from them (`line-by-line`, `prs-shipped:250`) are stored on the user's machine,
so they are never renamed or reused.

An achievement whose feature is not offered is hidden while it is unavailable: First pipeline
appears only while the pipeline integration is offered. Progress made meanwhile still counts when
it appears. **No level gate may be hidden**, so no gate carries an availability rule. A gate whose
feature is a preview stays shown while the preview is off, with a how-to that says to turn it on
first. The voice achievements (Call sign, Speak up and All stations) are always shown; while Voice
addressing is off, their how-to says to turn it on first. Level 5 has two voice gates, All stations
and Spoken messages tier 500: both stay shown while Voice addressing is off, and All stations'
how-to says to turn it on.

### Ladders

Each ladder counts real outcomes, and each tier is an unlock of its own. A tier marked ◆ on the
page gates a level.

| Ladder | Counts | Tiers |
| --- | --- | --- |
| PRs shipped | Merged pull requests opened from Mission Control sessions | 1, 10, 50◆, 100, 250◆, 500, 1,000, 2,500, 5,000 |
| Tasks completed | Tasks of any kind that reach done | 1, 10, 50, 100, 500, 1,000 |
| Plans approved | Plans you approved | 1, 10, 50, 100, 500 |
| Questions answered | Question cards answered, by hand, voice or Foreman | 1, 10, 50, 100, 500, 1,000 |
| Ensembles run | Ensemble runs that complete, outside a tour | 1, 5◆, 10, 25, 50 |
| Repositories shipped to | Different repositories with at least one shipped pull request | 1, 3, 5, 10, 25 |
| Spoken messages | Messages you spoke that were delivered to an agent (`operator_request_deliveries.channel = 'voice'`), outside a tour's sessions | 10, 50, 100, 250, 500◆, 1,000 |

Spoken messages counts deliveries, never time: like every achievement, it has no hour-of-day or
run-of-days rule. Its first tier is 10, because Speak up already marks the first spoken message.
It is its own source (`outcomes:spoken-messages` in `src/server/achievements/sources/outcomes.ts`),
so a database whose outcome source backfilled before it shipped still backfills it.

## Levels

Level 0 is everyone's start. Levels 1 to 4 line up with Steve Yegge's levels 5 to 8, the four about
coding agents, and level 5 goes beyond his level 8. A level is earned when every one of its gating
achievements is unlocked, and levels are earned in order.

| Level | Name | Yegge | Gating achievements |
| --- | --- | --- | --- |
| 0 | Newcomer | Below level 5 | None |
| 1 | Solo | 5: one CLI agent, YOLO | First ship |
| 2 | Squad | 6: about 3 to 5 agents in parallel | Three at once, PRs shipped tier 50, On the calendar |
| 3 | Fleet | 7: 10 or more agents, managed by hand | Ten at once, PRs shipped tier 250, Standing orders |
| 4 | Orchestrator | 8: building your own orchestrator | Command deck, Your own resident, Workflow author |
| 5 | Maestro | None, shown as "Beyond Yegge 8": conducting ensembles and residents by voice, across repositories | Ensembles run tier 5, All stations, Spoken messages tier 500, Cross-repository ship |

Each level records where it stands against Yegge's levels (`LevelDef.yegge`): `below` his level 5,
`at` one of his levels, or `beyond` his level 8. The track, the next stop and the level-up dialog
read their label from it ("Below Yegge 5", "Yegge 6", "Beyond Yegge 8"), never from the level
number.

The level is computed from what is unlocked, so a level 4 user keeps level 4 until every level 5
gate is in. Three of Maestro's gates are new in the release that added it, so reaching level 5
always creates a batch of its own and so a celebration: a level-up dialog when the last gate
unlocks live, or the summary dialog, naming level 5, when the new sources' first backfill finds a
history that already meets every gate.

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

This release tracks the first-time achievements, the ladders, the record-backed discovery and
craft achievements, and the live-only achievements below.

## Record-backed achievements

These discovery and craft achievements are read from records Mission Control already keeps, so each
unlocks from history the first time achievements are on, and live from then on. Each is its own
source in `src/server/achievements/sources/records.ts`, with the id `records:<achievement id>`, and
its query is in `sources/record-queries.ts` beside it. The same query serves the backfill and the
live re-read, which runs after the registry event that accompanies the write, or after the write
notes achievement activity when it raises no event. Once an achievement is unlocked its source
reads nothing more.

| Achievement | Evidence |
| --- | --- |
| Bring your own work | A task carrying a task source's `source_id`. |
| Reviewer | A `diff`, `plan` or `plan-decisions` review approved, rejected or answered by you (`isAchievementOperator`). Foreman, a standing approval, a session driving another, a plain `home:` answer and an older row with no `resolved_by` do not count. |
| Answered | An `input` review answered by you (`isAchievementOperator`), never by Foreman. |
| Read the report | A report read by Mark read or by a reply (`reports.read_by` of `mark-read` or `reply`). |
| Archivist | A report published to the archive as a scout (`reports.published_archive_key`). |
| Speak up | A spoken message delivered to an agent (`operator_request_deliveries.channel = 'voice'`). |
| All stations | Three spoken messages, each delivered to a resident run (`resident_run_id`) of a different profile (built-in profiles count), each answered (`final_record_id`, stamped when the resident's written reply is bound to the request), all delivered within 15 minutes, with all three runs open at the latest delivery (`created_at` at or before it, `ended_at` unset or after it). |
| Workflow author | A workflow that is not built in, with a published version, and a completed run of that version. |
| Ensemble conductor | A completed ensemble run, outside a tour. |
| On the calendar | A recurring mission, archived ones included. |
| Standing orders | A task a recurring mission filed whose pull request merged. The backlog autopilot path counts only live. |
| Your own resident | A resident profile that is not a built-in one. |
| Trusted hands | A pull request YOLO mode merged (`inspector_prs.merged_at`, stamped only by a YOLO merge). |
| Right first time | A managed plan approved at revision 1, by any actor whose approval publishes it. |
| Stack landed | A stacked chain of two or more pull requests, all merged: a stacked task whose pull request merged on a chain of stacked tasks that all merged, or two or more pull requests one session created in one repository in one work episode, all merged. |
| Cross-repository ship | One task with two or more repositories (its primary and at least one in `task_repos`, which holds only the secondary ones) whose pull request merged in every one, read as the other merged-task outcomes read a merge: each secondary's on its `work_episode_prs` row, and the primary's on its work-episode binding or on a pull request the task's agent created (`work_episode_sibling_prs`) that is not outside the primary checkout (`in_checkout_repo = 0`) and not in one of its secondary repositories. A secondary repository with no merged pull request holds it back. |
| Plan to production | A plan task's work unit whose phase tasks (the ship, bugfix and document tasks in it, other than cancelled ones) all have a merged pull request. |

**Pruned history.** Completed workflow runs are deleted after 30 days, so Workflow author backfills
only from a run in that window; an older one counts only if a later run of the same workflow
completes. Every other record above is kept, so its achievement backfills from all of history.

A tour's own work counts for none of them: its `tour-demo` tasks, every review, report, voice
delivery, workflow run and YOLO merge of a session that ran one, and every ensemble run whose
member or attempt ran a tour's task or session (`notTourDemoEnsembleSql`). The Ensembles run
ladder applies the same ensemble rule.

All stations re-reads after a spoken delivery and after its answer is stamped: neither raises a
registry event, so `settleDeliveredPendingTurn` in `src/server/db.ts` and `settleFinal` in
`src/server/voice/direct-answer-records.ts` note achievement activity. `delivered_at`,
`created_at` and `ended_at` are all milliseconds since the epoch.

## Turning it on

An installation that has never chosen gets achievements on upgrade. The flag is `default-on`, so
nothing has to be switched. Someone who switched the flag off keeps it off; to turn achievements on
again, switch **Achievements** back on under **Settings > Feature flags > Advanced**, or switch
**Show achievements** back on in Settings > Achievements if only that was off.

**On first open after the upgrade**, a long-time user sees one summary dialog, counted from their
history: "You've already earned n achievements and reached level m, Name." It fills the track
from 0, breaks the count down by group and names what counts only from today (see
[Celebrations](#celebrations)). That dialog is the first-run notice. A **What's new** card also
points at Settings > Achievements. A new installation's backfill finds nothing, records no batch,
and shows no dialog.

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

[Voice practice](voice.md#voice-practice) is a tour on a page of its own: the window opens once its
practice agents have started, Finish on the last step closes it as `finished`, which counts toward
Tour guide, and leaving the page any other way closes it as `exited`.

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
turns the unlock chime off. Both live in Settings > Achievements (see
[Page and settings](#page-and-settings)). Both keys stay operational state,
so a settings backup never carries or restores them.

## Page and settings

Your track is available when the **Achievements** feature flag and **Show achievements**
are both on. See [Navigating by voice](voice.md#navigating-by-voice) for the voice shortcut.

While the flag is on, these surfaces exist. While it is off, none of them renders: no glyph, no
route (`#/achievements` lands on the fleet), no Settings category and no palette row.

- **The ✦ glyph** sits in the title bar's tools cluster, before the ⚙ gear, and opens
  `#/achievements`. It carries no level, count or dot, and takes the gear's tint while its page is
  open. It is the optional title-bar item `achievements`, so Settings > Display > Title bar can hide
  it; hiding it keeps achievements on and the page reachable from the palette and Settings. That
  row is listed only while achievements are shown.
- **The page**, `#/achievements`, is the Career track: the header ("Your track", the level and how
  many of the achievements on offer are earned), the level track with each level's gates, the next
  stop with a card per gate, the ladders with their log-spaced tick rails (◆ marks a tier a level
  needs), and the First time, Discovery and Craft groups with every offered achievement, locked or
  unlocked. A locked item shows its how-to; an unlocked one what you did and when ("Before <day>"
  for one the backfill found, "Just now" or the day for a live one). It reads the achievements store,
  so it updates live. `#/achievements?item=<key>` scrolls to an achievement (or a tier's ladder),
  which glows once and settles; under reduced motion it keeps a static highlight. First pipeline is
  hidden while the pipeline integration is not offered, and Call sign, Speak up and All stations
  (in its group and on a next stop card) say to turn on Voice while it is off. With the off switch
  off the page shows an off state linking to Settings.
- **Settings > Achievements** (✦, Sessions) holds the **Show achievements** switch, the chime row,
  "Play a chime when you unlock something", with ♪ Hear it, and a note on where to find the page.
  The switch is drawn because the flag's stage is `default-on`; while a flag is a preview the panel
  draws a note pointing at its Feature flags row instead (`achievementsSwitchShown`). Both keys are published to `mission_settings`
  (`ui.achievementsEnabled`, `ui.achievementsChime`), as is the glyph's row
  (`ui.hiddenTopbarItems.achievements`). That row follows the same rule as its Display checkbox:
  the `available` predicate on the `achievements` entry in `src/shared/topbar-items-settings.ts`,
  which both the panel and the server owner read.
- **The palette** lists an Achievements page row while achievements are shown.
- **Chimes.** `src/web/lib/chime.ts` has two kinds of its own, `achievement` (a short rising
  two-note figure) and `achievement-level` (the same opening, a little longer), distinct from the
  voice routing chime and sharing its rate limit and gesture rule. Hear it plays `achievement`.
- **Skins.** The tone is `--achievement`, an alias of each skin's `--find`, used for fills, borders,
  rails and emblems. The few gold words use `--achievement-ink`, which Daylight and Paper darken to
  clear 4.5:1. Body text stays in `--fg` and `--muted`.

None of these surfaces records a telemetry experience event: App's route effect skips the page and
the Settings category, and the palette records no selection for a row that leads to either
(`src/web/achievements/telemetry.ts`).

## Batches

Every unlock arrives in a batch, and every unlock found in one evaluation pass shares one batch, so
several unlocks earned together are one celebration. A batch is `live`, `backfill`, or `back-on`
(the batches held while the off switch was off, folded together). Each records the level before it
and, when the level rose, the level reached. A batch is waiting to be delivered while its status is
`pending`; one created while the off switch is off is `quiet` until it is merged into a `back-on`
batch. A dashboard that shows a `pending` batch's celebration marks it `celebrated`. One created
during Away mode is `digest` until a "While you were away" card has shown its lines, then
`digest-claimed`; no path turns either back into `pending`.

## Celebrations

Unlocks are celebrated inside the dashboard and never interrupt work. There is no macOS
notification, ever.

- **An ordinary unlock is a ribbon** directly under the title bar, across the content and below
  any dialog. It shows the emblem, an eyebrow ("Achievement unlocked · Discovery", or "Ladder tier ·
  gates level 3"), the name, what you did and "Nicely done.", a mini 0 to 5 track and "+n more"
  when several arrived together. For an unlock a level needs it says how far that level is now:
  "That's 1 of 3 for Fleet; Ten at once and Standing orders are still needed." **View on your
  track** opens `#/achievements?item=<key>`, where the item glows once. The ribbon is a status
  region and never takes focus; it goes after 7 seconds with a draining bar, waits while a pointer
  or keyboard focus rests on it, and under reduced motion keeps its timer but drops the animation.
- **A level reached is a centred dialog**: "Level n · Yegge level m" ("Level 5 · Beyond Yegge 8"
  for Maestro), the level's name, what earned it, the compact level track with its marker sliding
  to the new station, the next stop with its gates and how to meet them (at level 5, the note that
  it is the highest level for now), and what else unlocked with it. **View your track** opens the
  page; Close or Escape dismisses it.
- **The first enable and a return from the off switch each show one summary dialog.** The backfill
  says "You've already earned n achievements and reached level m, Name.", fills the track from 0,
  breaks the count down by group, and names what counts only from today. It says nothing about the
  level cap. Back on says "n earned while they were off", lists them, and names the level reached
  when one was. **Later** dismisses it; **See your track** opens the page.

`src/web/achievements/celebrations.ts` is the queue. It reads the store's undelivered (`pending`)
batches and merges everything pending into **one** celebration led by the biggest: a backfill or
back-on batch makes it that summary, listing the live unlocks pending with it; otherwise a level
reached makes it the level-up dialog, then a ladder tier, then a one-off leads a ribbon. It
acknowledges every merged batch as it is shown (`POST /api/achievements/batches/:id/ack`, which
turns `pending` into `celebrated` and tells every other dashboard window to drop it), and plays one
chime, `achievement-level` for a level-up and `achievement` otherwise, unless **Play a chime when
you unlock something** is off. The chime keeps the `unlockAudio()` gesture rule: a browser that has
not allowed sound yet stays silent rather than queueing it.

**When a celebration waits.** Nothing plays while a spoken reply is playing (the speech job of
`voice_state` is `speaking`) or push-to-talk is held (`voice_state.mode === "push-to-talk"`;
`pushToTalkSession` only says push-to-talk is configured), while Away mode is on, while a guided
tour runs in any dashboard window (the view's `tourActive`), while achievements are off, or while
the "While you were away" card is open. The voice hold has no time limit: it ends when the daemon
clears `voice_state`. What piles up meanwhile plays as one celebration once all are clear. Away and
back, earned by opening the digest, therefore plays after you close the card.

**Away mode.** Nothing earned during Away mode is ever celebrated. While Away is on, every new
batch, whatever its kind, is `digest` rather than `pending` (the off switch still wins: while it is
off a batch is `quiet`). Its unlocks become lines in the "While you were away" card: one per unlock
for a live batch, the summary lines for a backfill or back-on batch, and a level reached as the
highlighted lead line. A backfill's headline already names the level it reached, so it leads the
card without a level line of its own. The rollup gains "n achievements · n level", and the foot gains **Open
achievements**. While away, the Away watcher folds one `achievement` alert per unlock into the open
window, only so the away card's count includes them; these never notify.

The achievement lines are durable. The watcher's own digest is memory only and handed over once,
so it is never their record: every `GET /api/away/digest` while Away is off rebuilds them from the
batches still `digest`, whether or not the watcher has a window to hand over, and names those
batches in `achievementBatchIds`. Reading changes nothing. A digest of achievement lines alone is
not empty. After the card has rendered them, the dashboard posts the receipt,
`POST /api/achievements/digest/ack` with those ids, which marks each batch still `digest` as
`digest-claimed`; other ids change nothing, so a repeat is harmless. A lost response, a failed
build or a restart sends no receipt, so the next read shows the lines again. The view's
`awayDigestWaiting` is true while Away is off and a batch is still `digest`, and a dashboard reads
the digest whenever it is, not only on a return it saw: one opened after the return, or after a
restart, still shows the lines, and the receipt's event turns it false in every window. A second
window reading before the receipt lands may show the same lines once; that is a duplicate card,
never a celebration. An agent's digest read carries no achievement lines.

## The tracker

`src/server/achievements/tracker.ts` is the one evaluator, started with the daemon. Sources live in
`src/server/achievements/sources/`, one list per file, registered in `sources/index.ts`. A source
has a stable id (stored once it has backfilled), the keys and ladders it can report, an optional
`backfill(db)` and an optional live half. The outcome source re-reads its records after a task
reaches done, a review settles, an ensemble or resident run moves, the archive library changes, or
a merge is stamped (`noteAchievementActivity` in `src/server/achievements/activity.ts`, called from
the merge stamps in `src/server/db.ts`, a spoken delivery in `src/server/db.ts`, the answer to a
spoken message to a resident in `src/server/voice/direct-answer-records.ts` and a YOLO merge in
`src/server/shipping/merge.ts`). Reads arriving together are coalesced into one pass.

## API and event

`GET /api/achievements` answers the achievements view, and 404 while the flag is off or to any
caller carrying an agent's credentials. The view holds the off switch's state, the level, every
unlock with its time and source (`backfill` or `live`), each ladder's value, the undelivered
batches (oldest first, each with its kind, keys and the level it reached), `firstEnabledAt`,
`tourActive` (see [the tour window](#the-tour-window)) and `awayDigestWaiting` (see
[Celebrations](#celebrations)). `POST /api/achievements/tour` is the dashboard's tour signal,
`POST /api/achievements/batches/:id/ack` acknowledges a celebration shown, and
`POST /api/achievements/digest/ack` (`{ batchIds }`) is the Away card's receipt; all three are
behind the same flag and refused to agents the same way.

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
There are two exceptions, and only two:

- The `mission_settings` listing names the Achievements flag and its setting rows: the off switch,
  the chime and the glyph's title-bar row.
- Copilot, and only Copilot, reads your level, unlocks and ladders through one tool,
  `copilot_get_achievements` (`POST /mcp/copilot/progress`), to judge what to teach next and at
  what [teaching level](copilot.md#teaching-level). Only Copilot's own session may call it, no other
  agent's Mission Control server offers it, and it is refused while the flag or the off switch is
  off. Its name appears only in Copilot's Persona, wake prompt and tool lists.

`test/achievements-agent-invisibility.test.ts` holds that line.
