# Work streams: group sessions across repositories, filter by them, complete them

Status: scope with every product decision made. Drafted 2026-12-19, then refined the same day in
a grill session with Jordan (five rounds, D1 to D21 below). Implementation waits on the Phase 0
mock-up review (D22 and D23). Owner: Jordan.

The [phase index](phased-plan.md) records the merge gates, current repository findings and
verification owners. Jordan chose repository-native planning on 2026-12-20 to keep the
phase guides beside this tracked source. Review uses static HTML and an Inbox decision on
the text. Only the Markdown goes into the planning pull request.

## Goal

An operator running many agents across several repositories can group the work by what it is
for, not where it lives. A **work stream** is a named group of tasks and the sessions running
them, in any number of repositories. Every new task joins a chosen stream or the **Default**
stream. The fleet can be filtered to one stream. When the work in a stream is finished, the
operator marks it complete and the stream is archived: gone from the fleet, still findable, and
reopened if work comes back.

## What a work stream is not

Mission Control already has several groupings. A work stream overlaps each of them, but none
can stand in for it:

| Existing concept | Why it is not a work stream |
|---|---|
| Work unit (`tasks.work_unit_id`, [work units](../../work-units.md)) | Minted by Mission Control, never chosen by a request body, written once, never displayed. It records lineage (a plan and its phases). A stream is chosen by the operator, can be changed, and is the thing the UI shows. |
| Labels (`tasks.labels`) | Free-form strings, up to 12 per task, imported from GitHub issues, with no record behind them, so no name, status or lifecycle. They are not on `TaskSummary`, so the board cannot see them. |
| Multi-repository task (`task_repos`) | One task with one conversation touching several repositories. A stream groups many tasks. |
| Ensemble (`ensemble_runs`) | Mission Control's own container for N attempts at one task. A stream is the operator's container for unrelated tasks. |
| Recurring mission (`mission_schedules`) | A template that produces tasks over time. Its occurrences can belong to a stream. |

The ensemble frame on the board and the recurring mission's Archive are the closest UI
precedents, and this scope reuses both patterns.

## Decisions (settled with Jordan, 2026-12-19)

Each decision was asked with a recommendation and alternatives. The answer column is what
Jordan chose. D1 to D21 all matched the recommendation. D22 and D23 came from Jordan after the grill.

| # | Question | Answer |
|---|---|---|
| D1 | What does a stream hold membership of? | **Tasks.** A session shows the stream of the task it is running. A session with no task (a terminal session started outside Mission Control, a home session) is in Default. |
| D2 | How many streams can a task be in? | **Exactly one**, or Default. Labels already cover many-to-many tagging. |
| D3 | What is the main dashboard surface? | **A filter switcher** beside fleet search that narrows the board, console rail and backlog. Not swimlanes, not a separate main page. |
| D4 | What does completing a stream do? | **Archives it.** Hidden from the switcher, Dispatch and the board. Listed under Completed with its history and **Reopen**. |
| D5 | Which tasks block Mark complete? | **Running, dispatching, hibernated and backlog** tasks. Failed and cancelled count as finished, like done. |
| D6 | Every task is finished but some sessions are still open (an unclosed chat, a Ship session left idle after its merge). | **Mark complete offers to close them** (Complete & close each). Declining leaves them open, shown under All. |
| D7 | A finished task in an archived stream starts working again. | **The stream reopens automatically** and a status notice says why. |
| D8 | Can a task change stream after it is created? | **Any time, at any status**, to any open stream. An archived stream is refused as a target. |
| D9 | Which stream does Dispatch preselect? | **The stream the fleet is filtered to**, else Default. Always changeable. |
| D10 | What happens to residents under a stream filter? | **They stay visible.** Resident runs belong to no stream (Default) and their cards are exempt from the filter. |
| D11 | How does a filtered fleet show a session that needs you in another stream? | **A needs-you count beside that stream in the switcher.** The attention inbox stays fleet-wide. |
| D12 | What may agents do? | **Work an agent spawns inherits its stream.** An agent may name Default or an existing open stream. Only the operator creates, archives, reopens or deletes streams. |
| D13 | Backlog tasks are all that block Mark complete. | **Mark complete offers to move them to Default or cancel them**, rather than staying disabled. |
| D14 | Where is the filter remembered? | **In the page address**, per window. It survives a reload, and each window can show its own stream. |
| D15 | What does a stream record hold? | **A name and a colour.** A description and Dispatch defaults (repositories, workflow) are left for later. |
| D16 | What is Default? | **Always called Default**, always first in the switcher, never renamed or archived. Stored as `NULL`, so existing tasks need no backfill. |
| D17 | How do cards show their stream? | **A colour marker on each card while viewing all streams**, hidden while filtered to one. Default cards carry no marker. |
| D18 | When can a stream be deleted? | **Only if it never had a task.** Anything with history is archived instead. |
| D19 | What is it called? | **"Work stream"** in the UI and docs, `work_stream` in storage. Plain "stream" already names the event stream and the transcript stream. |
| D20 | What is in the first usable release? | **The dashboard** (switcher, Dispatch field, moving tasks, completion, the Work streams page) **plus automatic inheritance.** The `mctl` and MCP surfaces and stream settings on recurring missions and task sources come in the next phase. |
| D21 | New work is created into an archived stream (an open chat in it spawns a task, a retro follow-up is approved after archiving). | **The stream reopens automatically**, with the same notice as D7. |

D7 and D21 make one rule: **an archived stream reopens whenever it holds work again**, whether a
task in it becomes non-terminal or a new task inherits it.

**D22 (Jordan, after the grill).** Before any implementation, Phase 0 produces mock-ups for
review: **at least five different designs for every view the feature touches**, and Jordan
selects one per view. The section 5 designs are placeholders until then: where a selected
mock-up differs from them, the mock-up wins and this plan is updated to match before Phase 1
starts.

**D23 (Jordan).** The implementation sessions implement the selected mock-ups. Every
implementation task depends on the Phase 0 task. Before Phase 0 completes, it updates each
waiting implementation task so that the task names the selected mock-ups it must build. See
[Task structure](#task-structure).

### Additional decisions from the phasing interview, 2026-12-20

- **D24.** When a never-used work stream is selected by a recurring mission or task source,
  Delete shows the references and requires reassignment first. It never silently redirects
  future work to Default.
- **D25.** When an Inbox action, voice command or direct link opens a session outside the
  window's stream filter, reveal it in All streams in that window.
- **D26.** In the first dashboard release, voice can select an existing open work stream or
  Default in Dispatch. Keep the four guided steps.

## Design

### 1. Membership lives on the task

The stream id is stored on the task: `tasks.work_stream_id`, nullable, where `NULL` means
Default (D1, D16). A session shows its task's stream through `TaskSummary.workStreamId`.

Why the task and not the session:

- The task is the durable, restart-safe record. It already spans repositories (`task_repos`) and
  has a clear lifecycle (`TASK_STATUSES` in `src/shared/types.ts`, `isTerminalTask` and
  `isActiveTask` in `src/shared/task-status.ts`).
- A session id is not stable: terminal ids re-mint on every restart, and the per-conversation
  note key rotates on `/clear`. Session-keyed rows (`session_blockers`, `foreman_invites`) need
  explicit re-keying on every rotation.
- `Session.task` is already compared with `byJson` in `SESSION_FIELD_COMPARATORS`
  (`src/server/registry.ts`), so a new `TaskSummary` field reaches the browser without a new
  comparator.

Unlike `work_unit_id`, the column is mutable (D8). `upsertTask` writes it plainly, with no
`COALESCE` guard.

### 2. The work stream record

A new table, `work_streams`:

| Column | Meaning |
|---|---|
| `id` | `ws_` followed by a ULID, minted by the daemon. A persisted identifier, so the prefix is final once shipped. |
| `name` | Trimmed, 1 to 48 characters. Unique case-insensitively among all streams that exist, open or archived, so reopening never clashes. Creating a name an archived stream holds is refused with "Reopen it or choose another name". |
| `color` | One swatch from the same fixed palette as the repository group swatch (D15). |
| `status` | `open` or `archived`. |
| `first_task_at` | Set once, when the first task joins. Deletion requires `NULL` and no current references (D18, D24). |
| `created_at`, `archived_at`, `updated_at` | Timestamps. |

Each open stream also carries task counts by status (`backlog`, `active`, `hibernated`,
`done`, `failed`, `cancelled`), a count of open sessions, and a needs-you count, all computed by
the daemon. The browser cannot count them itself: the Registry limits evictable finished tasks to the 50 most recent
rows (`RECENT_TERMINAL_TASKS`) and emits `task_remove` for older ones.

**Bounds** (the change contracts require them to be stated and pinned by a test):

- At most 50 open streams through creation or a manual reopen. An automatic reopen (D7, D21)
  is never refused, because refusing it would strand live work.
- Each reconnect snapshot carries at most **50 open** named summaries in ascending id order
  and **20 archived** summaries by descending archive time, then descending id. Default
  counts sit separately. Include totals, continuation cursors and the needs-you count for
  open streams outside the window. Keep repository, task and session lists out of summaries.
- Both collections are paged. Every stream remains reachable through the list and by id,
  including one automatically reopened beyond the first 50. Absence from the snapshot
  never proves a stream was archived or deleted.

### 3. Completion and reopening

The readiness predicate lives once, in `src/shared/work-stream.ts`, so the daemon decides with
it and the dashboard explains with it:

| What the stream holds | Mark complete |
|---|---|
| Any running, dispatching or hibernated task | Disabled. The tooltip names what is left, for example "2 running, 1 hibernated". |
| Backlog tasks, and nothing running or hibernated | Enabled. The dialog requires a choice for the backlog: **Move N to Default** or **Cancel N** (D13). |
| Open sessions whose tasks are all finished | Enabled. The dialog lists them and offers **Close N sessions**, which runs Complete & close for each. It can be declined (D6). |
| Only done, failed or cancelled tasks | Enabled, with a plain confirmation. |

- The route checks the dialog snapshot before acting and re-reads readiness in the archive
  transaction. Reject unexpected changes. Report partial cancellations and leave the stream
  open on failure. Close confirmed sessions only after commit.
- Archiving sets `status = archived` and `archived_at`. Tasks keep their stream id, so a reopened
  stream has its history intact.
- Dispatching or moving a task into an archived stream is refused, and the pickers never list
  archived streams.
- **Automatic reopen (D7, D21).** On every task write while enabled, the daemon checks whether the task's
  stream is archived and the task is non-terminal or newly created. If so it reopens the stream
  in the same transaction and emits a status notice: "Payments v2 reopened: Fix retry backoff
  is working again". The rule lives in one place, so requeue, retry, `reopenIfWorkResumed`,
  inheritance and any later path all get it without listing them.
- A window filtered to a stream that is archived, deleted or unknown falls back to All streams
  with a status notice. The same happens for an address naming such a stream.

### 4. How a new task gets its stream

There is one resolver, beside `creationWorkUnitId` in `TaskManager.create`
(`src/server/tasks.ts`). Every creation path passes a stream source, never a raw column write,
so the rules below are one table-driven test. Inheritance follows D12: work started from inside
a stream stays in it.

| Creation path | Stream |
|---|---|
| Dashboard Dispatch and Add to backlog | The operator's pick. Preselected from the fleet filter, else Default (D9). |
| Pipeline task from Dispatch | The operator's pick. |
| MCP `create_task` from a session bound to a task (plan phases, chat delegation) | The caller task's stream. From Phase 3 an agent may name Default or an open stream instead (D12). |
| MCP `create_task` from a session with no task, MCP `run_task`, `mctl run`, the modv2 launcher, home-session drafts | Default. From Phase 3 the caller may name an open stream. |
| Ensemble members, retries and replacement | The source task's stream. |
| Retro follow-up, session retro task, failed chat retry, report and voice-reply follow-ups | The source task's stream. The report and voice-reply follow-ups know `originalTaskId` but mint a new work unit today; streams inherit anyway. |
| Recurring mission occurrence | Default until Phase 3 adds a stream field to the schedule. |
| Task source import (GitHub, Jira) | Default until Phase 3 adds a stream setting to the source. |
| Resident runs, the Copilot resident, tours, voice practice, launch-failure reports | Default (D10). |
| Requeue, reschedule, assign, dispatch from backlog, restore, hibernate and resume, runtime transfer | Unchanged, because the row is the same. |

An inherited stream that is archived reopens (D21).

### 5. Dashboard

**Stream switcher on the Fleet page (D3).** It is a compact control in the top bar beside fleet
search, not a new page segment. A new segment trips the four guards in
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

- **The address (D14).** The selection lives in the route, `#/fleet?stream=<id|default>`, the
  way Scouts and Runs keep their filters. It survives a reload, each window holds its own, and
  `mctl open` can link to it. The chip shows whenever a filter is active, honouring the rule
  beside fleet search in `src/web/App.tsx` that a filter never acts with nothing on screen
  saying so.
- **One filter point.** The filter is applied in the `fleet` memo in `App.tsx`, before
  `orderSessions`, exactly where fleet search applies. Column counts, repository groups and
  arrow-key order then agree. Search and stream filter combine. The backlog takes the same
  filter at `visibleBacklog`.
- **Residents (D10).** Resident cards are exempt from the stream filter.
- **Needs-you (D11).** Each switcher row shows its daemon-computed needs-you count. The
  attention inbox stays fleet-wide.

**Dispatch field.** A **Work stream** combobox under Repo in `DispatchModal`:

- It is preselected from the filter (D9), and **New work stream…** creates one inline.
- It touches `DispatchDraft`, `EMPTY_DISPATCH_DRAFT`, `draftsEqual`, `draftFromTask`,
  `taskUpdatePatch`, `nativeDispatchInput` and `DispatchSchema`, and the voice form targets (D26).
- The guided pass keeps its four steps. The field is prefilled, so it needs no step.

**Session.** A stream chip in the `.detail-sub` band of `ConsoleDetail`, beside
`ScheduleOriginChip`. Clicking it offers **Filter to this stream** and **Move to…** (D8).

**Card marker (D17).** A coloured marker in `SessionTile`'s `.tile-marks` while viewing all
streams, omitted while filtered and for Default cards. It is registered in `DISPLAY_ITEMS`
(`src/web/lib/board-card.ts`) as the change contracts require, shipped on, so the operator can
still hide it.

**Backlog.** The filter applies, the card shows the stream chip, and bulk edit gains **Move to
stream**.

**Work streams page.** A route without a top-bar segment, reached from the switcher and the
command palette, modelled on `EnsembleRuns` and the recurring missions' archive:

- open streams with counts, the repositories they touch, and needs-you;
- rename, colour, **Mark complete** (section 3), and delete for a stream that never had a task and has no remaining references (D24);
- a **Completed** section, paged, with **Reopen**.

**Command palette.** A provider listing open streams ("Filter to Payments v2"), plus **New work
stream**.

### 6. API, MCP and `mctl`

**Routes (Phase 1).** All mutations are parsed with `parseBody` and limited to operator callers
(D12):

- `GET /api/work-streams?status=open&cursor=…` (open by default, at most 50 per page)
- `GET /api/work-streams?status=archived&cursor=…` (at most 20 per page)
- `GET /api/work-streams/:id` for a specific stream, including one outside the snapshot
- `POST /api/work-streams`
- `POST /api/work-streams/:id/update` (name, colour)
- `POST /api/work-streams/:id/complete`, with the dialog's choices: `backlog: "move-to-default" | "cancel"` and `closeSessions: boolean`
- `POST /api/work-streams/:id/reopen`
- `DELETE /api/work-streams/:id`

**Task fields (Phase 1).**

- `DispatchSchema.workStreamId`.
- `UpdateTaskFieldsSchema.workStreamId`. This is an annotation field, editable in any status
  (D8), as labels are.
- `workStreamId` in the bulk-update schema.

**MCP (Phase 3).**

- `create_task.workStream`: `"inherit" | "default" | <open stream id>`. Omitting it inherits.
- A `list_tasks.workStreamId` filter. The cursor hash in `readTaskPage`
  (`src/server/mcp-task-reads.ts`) must include it.
- A `workStreamId` field in task results.
- A read-only `list_work_streams`.
- No MCP tool creates, archives, reopens or deletes a stream (D12).

**`mctl` (Phase 3).** `mctl ls --stream` (in `src/cli/commands/ls.ts` and the `home-dispatch`
session-list schemas), `mctl run --stream`, and a `stream` field on rows. `docs/cli.md` gets
matching entries.

### 7. Change-contract checklist

- **`src/shared/work-stream.ts`:**
  - the id format, the `WorkStream` type and name normalization;
  - the readiness predicate and the reopen rule.
  - It must stay browser-safe, with no `node:` imports.
- **`src/shared/types.ts`:**
  - `Task.workStreamId` and `TaskSummary.workStreamId`;
  - `ServerEvent` variants `work_stream_upsert` and `work_stream_remove`;
  - a snapshot field `workStreams`.
- **`src/server/db.ts`:**
  - the table in the base schema;
  - `migrateWorkStreams`: the table, `addColumn(tasks, work_stream_id)`, then an index on
    `(work_stream_id, status)`;
  - advance `CURRENT_DATABASE_SCHEMA_VERSION` from the merge base by one with its log line (177 at phasing);
  - the `upsertTask` column list;
  - an upgrade test.
- **`src/server/registry.ts`:**
  - the collection and `snapshot()`;
  - count recomputation on every task upsert or remove, for both the old and the new stream on a
    move;
  - an explicit `LINE_INPUT_EVENTS` decision: leave both events out, since the Line reads no
    stream, and say so in the comment.
- **`src/web/useEventStream.ts`:** `MissionState.workStreams` and exhaustive cases.
- **A new owner, `src/server/work-streams/`** (manager and routes). The daemon stays the only
  writer, and Foreman reads over HTTP only.
- **Docs:**
  - a new `docs/work-streams.md`, linked from `docs/README.md`;
  - a glossary entry;
  - the `database-and-migrations.md` table paragraph;
  - a "not the same as" note in `work-units.md`;
  - `cli.md` in Phase 3.

### 8. Feature flag

Add `work-streams` at stage `preview` in `FEATURE_FLAGS`
(`src/shared/feature-flag-registry.ts`), gated as follows:

- the routes use `requireFeature`;
- the snapshot field and stream events are gated;
- the dashboard gates the switcher, Dispatch field, chips, card marker and page with
  `useFeatureFlag`.

With the flag off, stored stream ids are kept and ignored, and the fleet is one undivided view
again. On every enable and on startup with the flag enabled, reconcile durable memberships
before serving stream reads, counts or snapshots. Reopen each archived stream with any
non-terminal task (`!isTerminalTask` covers backlog, dispatching, running and hibernated).
Leave terminal-only and empty archives alone. This uses the same uncapped automatic reopen
rule as live writes. Repeating the check produces no second transition or notice.

The flag follows the usual three pull requests: preview, default-on, retire. When Phase 2
ships, ask whether it gets a "what's new" card.

## Out of scope

- **Session-keyed streams (D1).** A session with no task stays in Default.
- **More than one stream per task (D2), and nested streams.**
- **Stream descriptions and Dispatch defaults** (repositories, workflow, harness, standing
  instructions) (D15).
- **Grouping the board by stream**, with stream frames like repository groups.
- **Per-stream Foreman concurrency caps** or backlog autopilot priorities.
- **Sitrep grouped by stream.**
- **Telemetry.** When added, the stream id should be a scoped, hashed ref and never a metric
  dimension, and the name is never exported. It is not a second unscoped key like
  `work_unit_id`.
- **Automatic completion**, after the recurring missions' `auto-on-conclusion` policy.

## Verification

**Unit tests (`test/`):**

- the database upgrade from both 170 and the immediate previous version opens and adds the table, column and index;
- the name rules, including uniqueness across archived streams;
- the readiness predicate for every row of the table in section 3;
- one case per row of the [creation-path table](#4-how-a-new-task-gets-its-stream);
- the reopen rule: a terminal task becoming active, a requeue, and an inherited new task each
  reopen an archived stream, in the same write;
- enable and restart with separate backlog-only, hibernated-only, dispatching-only and
  running-only archives, plus terminal-only and empty controls;
- exceed 50 open streams by automatic reopen, pin reconnect size and counts, find every id
  through pagination and direct lookup, and check count recomputation on a move;
- route refusals:
  - completing while running or hibernated work remains;
  - dispatching or moving into an archived stream;
  - deleting a stream that ever had a task.

**Playwright specs (`e2e/specs/`), with fake agents and selection by role or label:**

- **`work-stream-filter.spec.ts`:**
  - two tasks in two repositories in one stream and one in Default;
  - filtering shows only the stream's cards, resident cards stay, the chip is visible, and the
    filter survives a reload;
  - a hidden needs-you session is counted in the switcher;
  - the card marker shows under All and not while filtered.
- **`work-stream-dispatch.spec.ts`:** creating a stream inline from Dispatch, and the
  preselection when the fleet is filtered.
- **`work-stream-move.spec.ts`:** moving a running session through its chip, and a backlog card
  through bulk edit.
- **`work-stream-complete.spec.ts`:**
  - Mark complete is disabled with its reason while a task runs;
  - with only backlog left, the dialog requires Move or Cancel, and it offers to close open
    sessions;
  - the stream leaves the switcher, appears under Completed, and can be reopened.
  - The new modal calls `expectContentClearsBorder`.
- **`work-stream-reopen.spec.ts`:** requeuing a finished task of an archived stream brings the
  stream back with its notice.

**Definition of done:** the repository's usual gates (`typecheck`, `lint`, `konsistent`,
`build`, `smoke`, `test:e2e`). Run only affected unit and browser tests locally. CI runs the full suites.

## Phases

0. **Mock-ups for review (D22). No implementation starts until this is done.**
   - At least five distinct designs for each view the feature touches:
     1. the stream switcher in the top bar;
     2. the board filtered to one stream;
     3. the stream marker on board cards while viewing all streams;
     4. the console rail filtered to one stream;
     5. the Work stream field in Dispatch, with inline creation;
     6. the stream chip and Move in the session detail;
     7. the backlog: card chip, filter and bulk move;
     8. the Work streams page, with its Completed section;
     9. the Mark complete dialog;
     10. the reopen notice;
     11. the command palette entries.
   - Include every additional view as well, including voice selection, the recurring mission
     editor, task source settings, deletion with references and the display setting. Use
     Jordan's chosen Orca look in light and dark. The [inventory](phase-0-designs.md)
     sets the minimum and covers newly discovered views.
   - Each view's designs sit side by side on one self-contained page, written under the
     git-ignored `docs/mockups/work-streams/` as the mockups skill requires.
   - Jordan selects one design per view. The selected mock-ups move beside this plan in
     `docs/plans/work-streams/` and are committed with it. This plan is then updated to match
     them, and the rejected designs stay uncommitted.
   - Every implementation task depends on this one. Before completing, it updates each of
     them to name the mock-ups it must build (D23, [Task structure](#task-structure)).
1. **Foundation, behind the flag, no dashboard workflow.**
   - The table and column, the shared module, routes, snapshot and events.
   - The stream resolver in `TaskManager.create` with automatic inheritance on every path in
     section 4, and the reopen rule.
   - The Dispatch and task-update fields.
   - Unit tests.
2. **Dashboard: the first usable release (D20).**
   - The Fleet switcher with the address filter, needs-you counts and the resident exemption.
   - The Dispatch field with inline creation and spoken selection of an open stream or Default.
   - The session chip with Move, and the card marker.
   - The backlog filter, chip and bulk move.
   - The Work streams page with complete, reopen, rename, colour and delete.
   - The five core Playwright specs, voice coverage and `docs/work-streams.md`.
3. **Agents and command line.**
   - MCP `create_task.workStream`, `list_tasks.workStreamId` and `list_work_streams`.
   - `mctl ls` and `mctl run` with `--stream`.
   - Stream fields on recurring missions and task sources.
   - The command palette provider.

**Deferred ideas, outside the scheduled phases.**
   - Grouping the board by stream, per-stream Foreman caps and Sitrep grouping.
   - The telemetry ref and automatic completion.
   - Stream descriptions and Dispatch defaults.
   - The flag's default-on and retirement pull requests.

## Task structure

When this plan is phased into Mission Control tasks, the shape is fixed by D22 and D23.

**Dependencies.**

- **Every task**, including Phase 0, directly waits for the planning pull request and both
  outstanding Orca implementation merges named in the [index](phased-plan.md). This replaces
  the original assumption that Phase 0 could start immediately. It has no phase predecessor.
- **Every implementation task**, in Phases 1, 2 and 3, carries a `type: "task"` dependency on
  the Phase 0 task. The dependency is not satisfied until Phase 0 completes, so no
  implementation session starts before the mock-ups are chosen. Phase 1 also waits because the chosen designs can change its data and route shapes, such as what the
  switcher counts or what the Mark complete dialog sends.
- The order among Phases 1 to 3 is unchanged: Phase 2 depends on Phase 1, and Phase 3 on
  Phase 2.
- All of them sit in the backlog while they wait, which is what lets Phase 0 still edit them.
  `update_task` refuses a task that has left the backlog.

**What Phase 0 must finish before it completes.**

1. Produce at least five mock-ups for every affected view, including all eleven originally listed.
2. Get Jordan's selection, one per view, through `request_input`.
3. Move the selected mock-ups beside this plan in `docs/plans/work-streams/` and commit them
   with the plan.
4. Rewrite section 5 of this plan to describe the selected designs, and record each selection
   as a decision.
5. Update every waiting implementation task with `update_task`:
   - its intent names, view by view, the selected mock-up files it must implement;
   - its acceptance criteria say that the built UI matches them.
   Phase 1's intent names any data or route shape a selected design needs.
6. Only then submit the design change for review. Its merge releases Phase 1.

Schedule all four tasks before the planning pull request merges. Phase 0 verifies the three
backlog updates before its own merge. A missing or dispatched task blocks that handoff.

**What the implementation tasks must do.**

- **Build the selected mock-ups.** The selected mock-up is the specification for its view. A
  difference that cannot be avoided, such as a constraint the mock-up did not show, goes to
  Jordan through `request_input` before it ships. An implementation session never decides a
  deviation on its own.
- **Prove it.** Each view's Playwright spec asserts what the selected mock-up shows:
  - the controls and their accessible names;
  - the copy;
  - which elements are present in each state.
  The pull request attaches screenshots of the built view beside its mock-up as evidence, and
  never commits them.

## Risks

- **Threading.** There are about twenty creation paths, and four of them are missing from the
  work units table today. One resolver and one table-driven test guard against a path silently
  landing in Default.
- **The reopen rule.** It must sit on the task write path itself, not in each caller, or a
  future path that revives a task will leave live work inside an archive.
- **Count freshness.** Counts must come from SQLite on the daemon, because the browser's task
  map is pruned. Recompute them from the task write paths, not from a timer.
- **Hidden attention.** A filtered fleet must never hide a needs-you signal without counting it
  somewhere visible (D11).
- **Board order.** Filter before `orderSessions`, never at render time, or arrow keys will walk
  cards that are not drawn.
