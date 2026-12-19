# Work streams: group sessions across repositories, filter by them, complete them

Status: draft scope for review, 2026-12-19. Nothing here is adopted yet. The choices that need
a human decision are collected in [Decisions needed](#decisions-needed), each with a
recommendation. Owner: Jordan.

## Goal

An operator running many agents across several repositories can group the work by what it is
for, not where it lives. A **work stream** is a named group of tasks and the sessions running
them, in any number of repositories. Every new task joins a chosen stream or the **Default**
stream. The fleet can be filtered to one stream. When everything in a stream has finished, the
operator marks it complete and it leaves the fleet, while staying findable later.

## What a work stream is not

Mission Control already has several groupings. A work stream overlaps each of them but none
of them can stand in for it:

| Existing concept | Why it is not a work stream |
|---|---|
| Work unit (`tasks.work_unit_id`, [work units](../../work-units.md)) | Minted by Mission Control, never chosen by a request body, written once, never displayed. It records lineage (a plan and its phases). A stream is chosen by the operator, can be changed, and is the thing the UI shows. |
| Labels (`tasks.labels`) | Free-form strings, up to 12 per task, imported from GitHub issues, with no record behind them, so no name, status or lifecycle. They are not on `TaskSummary`, so the board cannot see them. |
| Multi-repository task (`task_repos`) | One task with one conversation touching several repositories. A stream groups many tasks. |
| Ensemble (`ensemble_runs`) | Mission Control's own container for N attempts at one task. A stream is the operator's container for unrelated tasks. |
| Recurring mission (`mission_schedules`) | A template that produces tasks over time. Its occurrences can belong to a stream. |

The ensemble frame on the board and the recurring mission's Archive are the closest UI
precedents, and this scope reuses both patterns.

## Proposed requirements (to confirm)

| # | Requirement |
|---|---|
| R1 | A work stream has a name, an optional colour, and a status of open or completed. It may span any number of repositories. |
| R2 | Every task belongs to exactly one stream. A task with no stream is in **Default**, which always exists, cannot be renamed and cannot be completed. |
| R3 | Dispatch and Add to backlog let the operator choose a stream or create one inline. The choice defaults to the stream the fleet is filtered to, else Default. |
| R4 | A task can be moved to another open stream at any time, from the session or the backlog card. |
| R5 | The fleet (board, console rail and backlog) can be filtered to one stream, to Default only, or to all streams. The filter survives a reload and is always visibly on screen while active. |
| R6 | A filter never hides a call for the operator: a hidden session that needs you is still counted in the stream switcher and in the attention inbox. |
| R7 | **Mark complete** is offered only when no task in the stream can still do work. A completed stream leaves the switcher, the Dispatch picker and the board, and stays listed under Completed, where it can be reopened. |
| R8 | Work an agent starts from inside a stream stays in that stream: plan phases, delegated tasks, ensemble members, retries and follow-ups inherit it. |

## Design

### 1. Membership lives on the task

The stream id is stored on the task, `tasks.work_stream_id`, nullable, where null means Default.
A session shows the stream of the task it is running, through `TaskSummary.workStreamId`.

Why the task and not the session:

- The task is the durable, restart-safe record. It already spans repositories (`task_repos`) and
  has a clear lifecycle (`TASK_STATUSES` in `src/shared/types.ts`, `isTerminalTask` and
  `isActiveTask` in `src/shared/task-status.ts`).
- A session id is not stable: terminal ids re-mint on every restart, and the per-conversation
  note key rotates on `/clear`. Session-keyed rows (`session_blockers`, `foreman_invites`) need
  explicit re-keying on every rotation.
- `Session.task` is already compared with `byJson` in `SESSION_FIELD_COMPARATORS`
  (`src/server/registry.ts`). A new `TaskSummary` field reaches the browser without a new
  comparator.

Consequence: a session with no task has no stream of its own. That covers discovered terminal
sessions, direct SDK sessions, home sessions and pipeline workers, and they show in Default.
Session-keyed membership for them is left out of v1 (decision D1).

### 2. The work stream record

A new table, `work_streams`:

| Column | Meaning |
|---|---|
| `id` | `ws_` followed by a ULID, minted by the daemon. A persisted identifier, so the prefix is final once shipped. |
| `name` | Trimmed, 1 to 48 characters, unique case-insensitively among open streams. |
| `color` | Optional swatch from the same fixed palette as the repository group swatch. |
| `status` | `open` or `completed`. |
| `created_at`, `completed_at`, `updated_at` | Timestamps. |

Each open stream also carries task counts by status (`backlog`, `active`, `hibernated`, `done`,
`failed`, `cancelled`) and a needs-you count, computed by the daemon. The browser cannot count
them itself: the Registry keeps only the 50 most recent finished tasks (`RECENT_TERMINAL_TASKS`)
and emits `task_remove` for older ones.

Bounds:

- At most 50 open streams.
- The snapshot carries open streams plus the 20 most recently completed.
- Older completed streams are fetched on demand from the Work streams page.

A stream can be deleted only while it has no tasks. Otherwise it is completed.

### 3. Completion

The daemon owns one predicate, in `src/shared/work-stream.ts` so the dashboard can explain it:
a stream can be completed when its counts show no `active`, `hibernated` or `backlog` task. A
`failed` or `cancelled` task counts as finished (decision D2).

- **Mark complete** is a desktop operator action. While the stream is not ready the control is
  disabled, and its tooltip says what is left ("2 running, 1 in backlog").
- The route refuses with the same reason if the counts changed in the meantime.
- Completing sets `status = completed` and `completed_at`. Tasks keep their stream id, so a
  completed stream can be reopened with its history intact.
- Dispatching or moving a task into a completed stream is refused, and the picker does not list
  completed streams.
- A done task can come back to life (`reopenIfWorkResumed`), and a running session could then
  sit in a completed stream. Recommendation: the stream reopens automatically and a status
  notice says so (decision D3).

### 4. How a new task gets its stream

There is one resolver beside `creationWorkUnitId` in `TaskManager.create`
(`src/server/tasks.ts`). Every creation path passes a stream source, never a raw column write.
That makes the full set of rules one table-driven test.

| Creation path | Stream |
|---|---|
| Dashboard Dispatch and Add to backlog | The operator's pick. Defaults to the stream the fleet is filtered to, else Default. |
| Pipeline task from Dispatch | The operator's pick. |
| MCP `create_task` from a session bound to a task (plan phases, chat delegation) | Inherits the caller task's stream. `workStream: "default"` or an open stream id overrides it. |
| MCP `create_task` from a session with no task, MCP `run_task`, `mctl run`, the modv2 launcher, home-session drafts | Default, unless an open stream is named (`--stream`, `workStream`). |
| Ensemble members, retries and replacement | The source task's stream. |
| Retro follow-up, session retro task, failed chat retry, report and voice-reply follow-ups | The source task's stream. The report and voice-reply follow-ups know `originalTaskId` but mint a new work unit today; streams should inherit anyway. |
| Recurring mission occurrence | The schedule's stream, a new template field (Default until set). |
| Task source import (GitHub, Jira) | The source's stream, a new per-source setting (Default until set). |
| Resident runs, the Copilot resident, tours, voice practice, launch-failure reports | Default (decision D5). |
| Requeue, reschedule, assign, dispatch from backlog, restore, hibernate and resume, runtime transfer | Unchanged, because the row is the same. |

### 5. Dashboard

**Stream switcher on the Fleet page.** A compact control in the top bar beside fleet search,
not a new page segment. A new segment trips the four guards in
`.agents/memory/topbar-page-segment-guards.md`, and Residents and Ensembles already prove the
route-without-segment pattern.

```
Fleet  Library  Runs  Scouts            [◆ Payments v2  ▾  ×]  [Filter sessions…]
                                        ┌────────────────────────────────┐
                                        │ All streams                 14 │
                                        │ Default                      5 │
                                        │ ◆ Payments v2  ● 2 need you  6 │
                                        │ ◇ Onboarding revamp          3 │
                                        │ ────────────────────────────── │
                                        │ New work stream…               │
                                        │ Manage work streams…           │
                                        └────────────────────────────────┘
```

- The selection lives in the route, `#/fleet?stream=<id|default>`, as Scouts and Runs keep
  their filters. It survives a reload and `mctl open` can link to it. The chip shows whenever a
  filter is active, honouring the rule beside fleet search in `src/web/App.tsx` that a filter
  must never act with nothing on screen saying so.
- The filter is applied in the `fleet` memo in `App.tsx`, before `orderSessions`, exactly where
  fleet search applies. Column counts, repository groups and arrow-key order then agree. The
  backlog takes the same filter at `visibleBacklog`.
- Needs-you counts per stream come from the daemon (R6). The attention inbox stays fleet-wide.

**Dispatch field.** A **Work stream** combobox under Repo in `DispatchModal`, preselected as in
R3, with **New work stream…** creating one inline. It touches `DispatchDraft`,
`EMPTY_DISPATCH_DRAFT`, `draftsEqual`, `draftFromTask`, `taskUpdatePatch`,
`nativeDispatchInput` and `DispatchSchema`, and optionally the voice form targets. The guided
pass keeps its four steps. The field is prefilled, so it needs no step.

**Session.** A stream chip in the `.detail-sub` band of `ConsoleDetail`, beside
`ScheduleOriginChip`. Clicking it offers **Filter to this stream** and **Move to…**. An optional
board-card swatch is added through the `DISPLAY_ITEMS` registry (`src/web/lib/board-card.ts`),
as the change contracts require, and is off by default.

**Backlog.** The filter applies, the card shows the stream chip, and bulk edit gains **Move to
stream**.

**Work streams page.** A route without a top-bar segment, reached from the switcher and the
command palette. It is modelled on `EnsembleRuns` and the recurring missions' archive:

- open streams with counts, repositories touched and needs-you;
- rename, colour, **Mark complete** and delete (empty streams only);
- a **Completed** section with **Reopen**.

**Command palette.** A provider listing open streams ("Filter to Payments v2"), plus **New work
stream**.

### 6. API, MCP and `mctl`

**Routes.** All mutations are parsed with `parseBody` and limited to operator callers:

- `GET /api/work-streams` (`?status=completed&cursor=` for history)
- `POST /api/work-streams`
- `POST /api/work-streams/:id/update`
- `POST /api/work-streams/:id/complete`
- `POST /api/work-streams/:id/reopen`
- `DELETE /api/work-streams/:id`

**Task fields.**

- `DispatchSchema.workStreamId`.
- `UpdateTaskFieldsSchema.workStreamId`. This is an annotation field, so it is editable in any
  status, as labels are.
- `workStreamId` in the bulk-update schema.

**MCP.**

- `create_task.workStream`, a choice of `"inherit" | "default" | <open stream id>`.
- A `list_tasks.workStreamId` filter. The cursor hash in `readTaskPage`
  (`src/server/mcp-task-reads.ts`) must include it.
- A `workStreamId` field in task results.
- A read-only `list_work_streams`.
- Creating, completing and deleting streams stay operator-only (decision D6).

**`mctl`.** `mctl ls --stream` (in `src/cli/commands/ls.ts` and the `home-dispatch` session-list
schemas), `mctl run --stream`, and a `stream` field on rows. `docs/cli.md` gets matching
entries.

### 7. Change-contract checklist

- `src/shared/work-stream.ts`: id format, `WorkStream` type, name normalization and the
  readiness predicate. It must stay browser-safe, with no `node:` imports.
- `src/shared/types.ts`:
  - `Task.workStreamId` and `TaskSummary.workStreamId`;
  - `ServerEvent` variants `work_stream_upsert` and `work_stream_remove`;
  - a snapshot field `workStreams`.
- `src/server/db.ts`:
  - the table in the base schema;
  - `migrateWorkStreams`: the table, `addColumn(tasks, work_stream_id)`, then an index on
    `(work_stream_id, status)`;
  - `CURRENT_DATABASE_SCHEMA_VERSION` 170 to 171 with its log line;
  - the `upsertTask` column list. This column is mutable, unlike `work_unit_id`'s `COALESCE`.
  - an upgrade test.
- `src/server/registry.ts`:
  - the collection, `snapshot()`, and count recomputation on every task upsert or remove,
    covering both the old and the new stream on a move;
  - an explicit `LINE_INPUT_EVENTS` decision. Recommendation: leave it out, because the Line
    reads no stream, and say so in the comment.
- `src/web/useEventStream.ts`: `MissionState.workStreams` and exhaustive cases.
- A new owner, `src/server/work-streams/` (manager and routes). The daemon stays the only
  writer, and Foreman reads over HTTP only.
- Docs:
  - a new `docs/work-streams.md`, linked from `docs/README.md`;
  - a glossary entry;
  - the `database-and-migrations.md` table paragraph;
  - a "not the same as" note in `work-units.md`;
  - `cli.md`.

### 8. Feature flag

Add `work-streams` at stage `preview` in `FEATURE_FLAGS`
(`src/shared/feature-flag-registry.ts`), gated as follows:

- the routes use `requireFeature`;
- the snapshot field is gated;
- the dashboard gates the switcher, Dispatch field, chips and page with `useFeatureFlag`.

With the flag off, stored stream ids are kept and ignored, so the fleet is one undivided view
again. The flag follows the usual three pull requests: preview, default-on, retire.

## Out of scope for v1

- Streams for sessions with no task (D1).
- Grouping the board by stream, with stream frames like repository groups.
- Per-stream Foreman concurrency caps or backlog autopilot priorities.
- Sitrep grouped by stream.
- Telemetry. When added, the stream id should be a scoped, hashed ref and never a metric
  dimension, and the name is never exported. It is not a second unscoped key like
  `work_unit_id`.
- Automatic completion, after the recurring missions' `auto-on-conclusion` policy.
- Stream-level defaults: standing instructions, repositories, workflow or harness for new
  dispatches.
- Membership in more than one stream, and nested streams.

## Decisions needed

| # | Question | Recommendation |
|---|---|---|
| D1 | Can a session with no task (discovered terminal, home session) join a stream? | Not in v1: it shows in Default. A note-key table with rotation handling can come later if it is missed. |
| D2 | What blocks Mark complete? | Any active, hibernated or backlog task. Failed and cancelled count as finished. When backlog tasks block it, offer "Move N to Default" or "Cancel N" in the confirmation rather than making the operator hunt them down. |
| D3 | A finished task in a completed stream resumes work. | Reopen the stream automatically and say so in a status notice. |
| D4 | One stream per task, or many? | One. Labels already cover many-to-many tagging. |
| D5 | Residents and the Copilot resident under a stream filter. | Residents are standing agents, not pieces of work: keep them in Default and keep resident cards visible under any filter, as their own band. |
| D6 | May agents create, move or complete streams? | Agents may inherit, pick Default, or name an existing open stream. Creating, completing and deleting are operator-only in v1. |
| D7 | Is "Default" a real row or the absence of a stream? | The absence: `NULL`. That needs no migration of existing tasks, and Default can never be completed by accident. |
| D8 | Name. | "Work stream" in the UI and docs, `work_stream` in storage. "Stream" alone collides with the event stream and transcript stream in this codebase. |

## Verification

**Unit tests (`test/`):**

- the database upgrade from 170 opens and adds the column and index;
- name rules and the uniqueness refusal;
- the readiness predicate;
- one case per row of the [creation-path table](#4-how-a-new-task-gets-its-stream);
- snapshot bounds and count recomputation on a move;
- route refusals: completing while not ready, and dispatching or moving into a completed stream;
- the MCP `list_tasks` filter and its cursor hash.

**Playwright specs (`e2e/specs/`), with fake agents and selection by role or label:**

- `work-stream-filter.spec.ts`: two tasks in two repositories in one stream and one in Default.
  Filtering shows only the stream's cards, the chip is visible, the filter survives a reload,
  and a hidden needs-you session is counted in the switcher.
- `work-stream-dispatch.spec.ts`: creating a stream inline from Dispatch, and the
  preselection when the fleet is filtered.
- `work-stream-move.spec.ts`: moving a running session through its chip.
- `work-stream-complete.spec.ts`: Mark complete is disabled with its reason while a task runs,
  enabled once the stream is done; the stream leaves the switcher, appears under Completed, and
  can be reopened. A new modal calls `expectContentClearsBorder`.

**Definition of done:** the repository's usual gates (`typecheck`, `lint`, `konsistent`,
`build`, `smoke`, `test:e2e`).

## Phases

1. **Foundation, behind the flag, no UI.** The table and column, the shared module, routes,
   snapshot and events, the stream resolver in `TaskManager.create` with every creation path
   from section 4 (Default where no choice exists yet), and the Dispatch and task-update fields.
   Unit tests.
2. **Dashboard v1.** The Fleet switcher with the route filter and needs-you counts, the Dispatch
   field with inline creation, the session chip with Move, the backlog filter, chip and bulk
   move, and the Work streams page with complete, reopen, rename and delete. The four
   Playwright specs and `docs/work-streams.md`. This is the first phase an operator can use.
3. **Agents and CLI.** MCP `create_task`, `list_tasks` and `list_work_streams`; `mctl ls` and
   `mctl run` `--stream`; stream fields on recurring missions and task sources; the palette
   provider; the optional card swatch.
4. **Later, as use shows the need.** Group-by-stream board frames, per-stream Foreman caps,
   Sitrep grouping, the telemetry ref, automatic completion, membership for sessions with no
   task, then the flag's default-on and retirement pull requests.

## Risks

- **Threading.** There are about twenty creation paths, and four of them are missing from the
  work units table today. One resolver and one table-driven test is the guard against a path
  silently landing in Default.
- **Count freshness.** Counts must come from SQLite on the daemon, because the browser's task
  map is pruned. Recompute them from the task write paths, not from a timer.
- **Hidden attention.** A filtered fleet must never hide a needs-you signal without counting it
  somewhere visible (R6).
- **Board order.** Filter before `orderSessions`, never at render time, or arrow keys will walk
  cards that are not drawn.
