# Achievements (preview)

Achievements give Mission Control users goals to reach by using the app. Each one either teaches a
feature (a locked achievement always says how to unlock it) or rewards a real outcome, such as a
merged pull request. Together they raise the user's Mission Control level from 0 to 4.

Achievements are behind the `achievements` preview flag in Settings > Feature flags. This release
ships the tracker, the catalogue, storage and a read API, and the dashboard's achievements page,
its ✦ title-bar glyph and Settings > Achievements (see [Page and settings](#page-and-settings)).
Celebrations are not drawn yet.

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

This release tracks the first-time achievements, the ladders and the record-backed discovery and
craft achievements below. The live-only discovery and craft achievements are listed but do not
unlock yet.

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
| Workflow author | A workflow that is not built in, with a published version, and a completed run of that version. |
| Ensemble conductor | A completed ensemble run. |
| On the calendar | A recurring mission, archived ones included. |
| Standing orders | A task a recurring mission filed whose pull request merged. The backlog autopilot path counts only live. |
| Your own resident | A resident profile that is not a built-in one. |
| Trusted hands | A pull request YOLO mode merged (`inspector_prs.merged_at`, stamped only by a YOLO merge). |
| Right first time | A managed plan approved at revision 1, by any actor whose approval publishes it. |
| Stack landed | A stacked chain of two or more pull requests, all merged: a stacked task whose pull request merged on a chain of stacked tasks that all merged, or two or more pull requests one session created in one repository in one work episode, all merged. |
| Plan to production | A plan task's work unit whose phase tasks (the ship, bugfix and document tasks in it, other than cancelled ones) all have a merged pull request. |

**Pruned history.** Completed workflow runs are deleted after 30 days, so Workflow author backfills
only from a run in that window; an older one counts only if a later run of the same workflow
completes. Every other record above is kept, so its achievement backfills from all of history.

A tour's own work counts for none of them: its `tour-demo` tasks, and every review, report, voice
delivery, workflow run and YOLO merge of a session that ran one.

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

## The off switch

`UiConfig.achievementsEnabled` (on by default) turns achievements off while the flag stays on.
Tracking carries on quietly: what unlocks meanwhile is held, and turning the switch back on folds
everything held into one batch, shown as one summary. Every flip of the switch is announced to the
dashboards, with the view alone when nothing was held. `UiConfig.achievementsChime` (on by default)
turns the unlock chime off. Both live in Settings > Achievements; during the preview the off switch
is the flag itself (see [Page and settings](#page-and-settings)). Both keys stay operational state,
so a settings backup never carries or restores them.

## Page and settings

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
  hidden while the pipeline integration is not offered, and Call sign and Speak up say to turn on
  Voice while it is off. With the off switch off the page shows an off state linking to Settings.
- **Settings > Achievements** (✦, Sessions) holds the chime row, "Play a chime when you unlock
  something", with ♪ Hear it, and a note on where to find the page. During the preview a note
  points to the flag in Settings > Feature flags in place of the "Show achievements" switch, which
  appears when the flag's stage becomes `default-on`. Both keys are published to `mission_settings`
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
batch.

## The tracker

`src/server/achievements/tracker.ts` is the one evaluator, started with the daemon. Sources live in
`src/server/achievements/sources/`, one list per file, registered in `sources/index.ts`. A source
has a stable id (stored once it has backfilled), the keys and ladders it can report, an optional
`backfill(db)` and an optional live half. The outcome source re-reads its records after a task
reaches done, a review settles, an ensemble or resident run moves, the archive library changes, or
a merge is stamped (`noteAchievementActivity` in `src/server/achievements/activity.ts`, called from
the merge stamps in `src/server/db.ts`, a spoken delivery in `src/server/db.ts` and a YOLO merge in
`src/server/shipping/merge.ts`). Reads arriving together are coalesced into one pass.

## API and event

`GET /api/achievements` answers the achievements view, and 404 while the flag is off or to any
caller carrying an agent's credentials. The view holds the off switch's state, the level, every
unlock with its time and source (`backfill` or `live`), each ladder's value, the undelivered
batches (oldest first, each with its kind, keys and the level it reached) and `firstEnabledAt`.

Every change emits one `achievements` server event carrying the whole view and the batch that
unlocked, or `null` when only a ladder moved. It is not in the reconnect snapshot: the dashboard's
store (`src/web/achievements/store.ts`) reads the route on every connect and whenever the flag
turns on, and forgets the view when it turns off. A read that stalls gives up after 15 seconds. See
[Event stream](event-stream.md#achievements).

## Privacy and agents

Achievement data stays in the local state database, in four tables that are never pruned and are
not part of a settings snapshot (see [the database guide](sqlite-database.html)). It is never sent
through telemetry: no telemetry catalog entry names achievements, every achievements route is
listed in `ACTION_EXCLUSIONS` (`src/shared/telemetry-sources/action-exclusions.ts`), reads included,
and the dashboard reads the route with a plain request that records no action.

Agents see nothing about achievements in prompts, standing instructions, MCP tools or skills. The
event stream (`/events`) withholds `achievements` events from a caller carrying an agent's marks,
exactly as `GET /api/achievements` refuses it.
The one exception is the `mission_settings` listing, which names the Achievements flag and its
setting rows: the off switch, the chime and the glyph's title-bar row.
`test/achievements-agent-invisibility.test.ts` holds that line.
