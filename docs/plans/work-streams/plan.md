# Work streams: group sessions across repositories, filter by them, complete them

Status: scope with every product decision made and all 30 Phase 0 Orca designs selected. Drafted
2026-12-19, refined the same day in a grill session with Jordan (five rounds, D1 to D21 below),
phased on 2026-12-20 (D24 to D26), and completed Phase 0 design selection on 2026-12-21 (30 views,
D27 to D29). Winning mock-ups live under [mockups/](mockups/01-fleet-switcher.html). Owner: Jordan.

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

### Design decisions from Phase 0 mock-up review, 2026-12-21

Per D22, where a selected mock-up differs from the provisional Section 5 placeholders, the
selected mock-up controls and this plan is reconciled before Phase 1 starts:

- **D27 (supersedes D3 placement; View 01 Option F).** The Fleet work stream switcher is a
  thin **44px left-column swatch rail** on `--shell-frame` along the left edge of Fleet (never
  a 5th top-bar page segment, and keeping the top bar beside search clean). Hovering or
  focusing expands a **228px floating flyout overlay** over the canvas edge with zero layout
  shift, carrying search, All streams, Default first, open streams with needs-you counts,
  off-page attention beyond 50, and New / Manage actions.
- **D28 (supersedes Section 5 Session detail chip; View 06 None).** Do not display a work
  stream chip or badge on Session detail (`ConsoleDetail`) in either Board drill-in or Console
  views. Keep Session detail clean; moving a running or idle session's task to another work
  stream (D8) opens the anchored Move picker (`mockups/11-move-picker.html`) from the session
  toolbar overflow menu (`...`) or card context menu.
- **D29 (View 15 Option B).** Completed (archived) rows in the collapsible Completed section
  of the Work streams page are expandable accordions that fetch and display archived task
  history (task titles, repositories, terminal statuses) on demand via
  `GET /api/work-streams/:id/tasks`, keeping task lists out of the bounded 72 KiB reconnect
  snapshot.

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

### 5. Dashboard and selected designs

All 30 touched views (the 28 baseline rows plus two companion surfaces discovered in the
repository: **Board drill-in rail** and **Top bar & left-rail display settings**) have explicit
Orca Dark and Orca Light selections approved by Jordan on 2026-12-21. The committed self-contained
HTML files under `docs/plans/work-streams/mockups/` are binding specifications for Phases 1 to 3.
Any unavoidable visual deviation requires Jordan's prior approval through `request_input`.

**Fleet switcher: thin 44px left-column swatch rail with hover-expand flyout (D27, View 01 Option F).**
Lives along the left edge of Fleet on `--shell-frame`, keeping the single-row top bar clean and
never adding a 5th page segment (honouring `.agents/memory/topbar-page-segment-guards.md`).
- **Resting state (44px):** All streams icon, Default ring, coloured diamond swatches for open
  streams with live orange needs-you count badges/dots, `+N` overflow indicator with attention dot
  when more than the visible icons exist, and pinned bottom New (`+`) and Manage (`sliders`)
  buttons.
- **Expanded state (228px flyout overlay on hover or keyboard focus):** Floats over the left
  canvas edge with zero board or rail reflow, exposing inline search across all open streams,
  All streams, Default first, open streams with exact needs-you pills and session counts, an
  off-page attention banner (`+N need you on later pages` with Load action), and New / Manage
  footer actions.
- **The address (D14).** The selection lives in the route, `#/fleet?stream=<id|default>`, the
  way Scouts and Runs keep their filters. It survives a reload, each window holds its own, and
  `mctl open` can link to it.
- **One filter point.** Applied in the `fleet` memo in `App.tsx`, before `orderSessions`, right
  where fleet search applies. Search and stream filter combine. Backlog and hibernated work take
  the same filter at `visibleBacklog` and `visibleHibernated`.
- **Residents (D10) and Attention (D11, D25).** Resident cards stay visible across stream filters.
  The attention inbox stays fleet-wide. Opening a hidden session via Inbox, voice focus, or a
  direct link clears the blocking stream filter to All streams in that window.

**Filtered Board, Card marker, Console rail, Board drill-in rail, and Session detail.**
- **Filtered Board (View 02 Option A):** Standard cross-repository Kanban lanes with a slim
  stream context strip above the lanes naming the active stream, repo count, resident exemption
  note, Manage, and Clear filter; empty stream state offers Dispatch into stream and Show all.
- **All-streams card marker (D17, View 03 Option B):** A quiet neutral hairline tag in
  `SessionTile`'s `.tile-marks` where only the 6px dot carries the stream's `REPO_PALETTE` colour.
  Shown only under All streams for non-Default cards, omitted when filtered and for Default, and
  registered in `DISPLAY_ITEMS` (`src/web/lib/board-card.ts`, shipped on).
- **Filtered Console rail (View 04 Option A):** Sticky stream header bar at the top of
  `.console-rail` with swatch, name, count, and Clear (`x`), preserving standard Needs you /
  Working / Idle tone order and Resident rows; folded 40px rail strip keeps the stream swatch
  and asking badge.
- **Board drill-in rail (View 05 Option B):** Single-row drill-in header whose Back button names
  the active stream (`<- Payments v2`, accessible name `Back to the board (Payments v2)`),
  preserving Idle collapsible sub-sections and folded strip.
- **Session detail (D28, View 06 None):** No work stream chip or badge is rendered on
  `ConsoleDetail` in either Board drill-in or Console views. Running and idle sessions reach the
  anchored Move picker (`mockups/11-move-picker.html`) from the session toolbar overflow menu
  (`...`) or card context menu.

**Dispatch, Inline creation, Voice selection, Ensemble Dispatch, Move picker, Backlog, and Bulk edit.**
- **Dispatch (View 07 Option A):** Paired two-column `Repository | Work stream` row at the top of
  `DispatchModal` (stacking below 560px), preselected from the window's active filter (else
  Default, D9) with a Reset to Default link; shared across Dispatch, Add to backlog, and edit
  backlog task; 4-step Guided pass stays unchanged.
- **Inline creation (View 08 Option A):** Choosing `New work stream...` swaps the combobox
  popover body into a compact create form (1-48 char name with counter, 6 circular swatches,
  inline duplicate and archived-name refusal banner, Back / Create & select) with zero modal
  stacking.
- **Voice Dispatch selection (D26, View 09 Option A):** In-modal `VoiceFormSubmission` strip
  confirming the spoken open stream or explicit Default with countdown/Stop, paired with the
  standard `VoiceCardView` candidate roster when spoken names are ambiguous.
- **Ensemble Dispatch (View 10 Option A):** Reuses the exact top `Repository | Work stream` row
  from Single mode and adds a Wave 1 membership summary line inside the launch preview.
- **Move picker (D8, View 11 Option A):** Anchored 290px searchable popover showing Default first,
  current membership checkmark, paged open streams beyond 50, immediate move on selection, and
  inline refusal banner if the target was concurrently archived.
- **Backlog (View 12 Option A) and Bulk edit (View 13 Option A):** Queued and Hibernated cards
  show a footer stream chip under All streams (omitted when filtered or Default), and the docked
  selection bar includes a direct `Move to stream...` shortcut beside `Edit N...`. `BacklogBulkEditModal`
  adds a `Work stream` BulkRow under Triage with a searchable combobox (`Leave as is`, `Default`,
  open streams) and mixed-values summary.

**Work streams page, Completed history, Create/Edit, Delete, Mark complete, and Notices.**
- **Work streams page (View 14 Option D):** Route without a top-bar segment (`#/work-streams`),
  single scrolling page showing Default summary, paged open streams (with progress bar, counts,
  repositories, needs-you badges, Filter/Edit/Complete/Delete actions, and Jump to Completed),
  followed by a collapsible `Completed work streams` section below Open.
- **Completed history (D29, View 15 Option B):** Paged 20 per page by `archived_at DESC`, with
  each row expanding as an accordion to fetch archived task history on demand via
  `GET /api/work-streams/:id/tasks`, alongside Reopen and inline 50-open-stream cap refusal.
- **Create and edit (View 16 Option A):** Compact Orca modal with live chip preview, 1-48 char
  name + counter, 6 labelled `REPO_PALETTE` swatches, and inline duplicate/archived/cap refusal.
- **Delete (D18, D24, View 17 Option A):** State-aware modal covering (1) never-used & unreferenced
  permanent delete confirmation, (2) task-history refusal offering `Mark complete instead`, and
  (3) referenced refusal listing recurring missions and task sources (including paused/disabled)
  with direct `Reassign ->` links.
- **Mark complete (D4-D6, D13, View 18 Option A):** Structured single-sheet modal with live
  readiness summary, unselected mandatory radio cards for backlog (`Move N to Default` vs
  `Cancel N`), opt-in checklist for open finished sessions (`Complete & close`, declinable), and
  inline stale-snapshot / partial-failure refresh banner. Blocked trigger remains disabled with a
  tooltip naming active/hibernated blockers.
- **Reopen notice (View 19 Option A) and Invalid filter notice (View 20 Option A):** Unified
  bottom-right Orca status cards following `AGENTS.md`'s settled status-notice rule (selectable
  text, click-anywhere dismiss, Tab-reachable `Dismiss` button, optional non-blocking `Filter` or
  `View in Completed` button with clean non-overlapping flex layout).

**Settings, Command palette, Automation, Launchers, and CLI.**
- **Display settings (View 21 Option A) and Top bar / left-rail settings (View 22 Option A):**
  Standard `DISPLAY_ITEMS` checkbox in `BoardCardPanel` with live `SessionTile` preview rendering
  View 03 Option B's neutral hairline tag; always-on 44px rail on Fleet with no extra top-bar
  toggle and an explicit note on Fleet search that hiding Search leaves the 44px rail visible.
- **Feature flag control (View 23 Option A):** Standard Preview row in `Settings > Feature flags`
  with clear two-sentence description and Off-state membership preservation guarantee.
- **Command palette (View 24 Option A):** Native `Jump to` / `Do` integration with `Work stream`
  kind chip, `Work streams` page navigation, `New work stream...` action (Phase 2), and dynamic
  `Filter to <stream>` rows with needs-you counts (Phase 3).
- **Recurring mission editor (View 25 Option A), Schedule detail (View 26 Option A), and Task
  source settings (View 27 Option A):** Shared Work stream combobox beside Repo in `ScheduleEditor`
  and inside GitHub/Jira task defaults in `TaskSourcesPanel`, `.rm-detail-chips` + attention
  banner in `ScheduleDetail`, retained archived-reference warnings, disabled-source retention,
  and reassignment highlight from Delete refusals.
- **Modv2 launcher (View 28 Option A), Home draft & approval (View 29 Option A), and CLI listing
  (View 30 Option A):** Searchable windowed `Work stream` step after Repo + `stepSummary` token,
  explicit `Work stream:` line in `draftSummaryText` / `run-gate` with stale-archive refusal
  recovery, and flexible `STREAM` column beside `TASK` in `mctl ls` + `filters: stream=...` in
  `mctl ls --watch`.

#### Phase 0 design selection ledger (2026-12-21)

Every row below received an explicit five-way (ten-way for View 01) selection from Jordan via
`request_input`. Rejected comparison pages remain git-ignored under `docs/mockups/work-streams/`.

| # | View | Chosen option | Owner | Published winner | Required data / route notes & refinements |
|---:|---|---|---|---|---|
| 01 | Fleet switcher | **F**: Thin 44px swatch rail + hover-expand 228px flyout overlay | Phase 2 | [01-fleet-switcher.html](mockups/01-fleet-switcher.html) | Supersedes D3 top-bar placement (D27). Uses snapshot open/Default/off-page needs-you counts & open pagination. |
| 02 | Filtered Board | **A**: Clean filtered lanes + subtle stream context strip | Phase 2 | [02-filtered-board.html](mockups/02-filtered-board.html) | Stream repo count & resident exemption note in strip; empty state offers Dispatch + Clear. |
| 03 | All-streams card marker | **B**: Neutral hairline tag in `.tile-marks` (dot only coloured) | Phase 2 | [03-all-streams-card-marker.html](mockups/03-all-streams-card-marker.html) | Uses `TaskSummary.workStreamId` + stream swatch/name lookup; hidden when filtered or Default. |
| 04 | Filtered Console rail | **A**: Sticky stream header bar + standard tone groups | Phase 2 | [04-filtered-console-rail.html](mockups/04-filtered-console-rail.html) | Preserves tone order & Residents; folded 40px strip shows stream swatch + asking count. |
| 05 | Board drill-in rail | **B**: Back button explicitly named with active stream | Phase 2 | [05-board-drill-in-rail.html](mockups/05-board-drill-in-rail.html) | Companion layout (`BoardView.tsx` `.board-col.is-rail`); `aria-label="Back to the board (<stream>)"`. |
| 06 | Session detail | **None**: Omit work stream chip from Session detail | Phase 2 | [06-session-detail.html](mockups/06-session-detail.html) | Supersedes Section 5 chip placeholder (D28). Move for running sessions lives in toolbar overflow / card context menu. |
| 07 | Dispatch | **A**: Paired two-column row beside Repo (`Repo \| Work stream`) | Phase 2 | [07-dispatch-modal.html](mockups/07-dispatch-modal.html) | Uses `DispatchSchema.workStreamId`; filter-seeded with Reset to Default; 4 guided steps unchanged. |
| 08 | Inline creation | **A**: In-popover swap form inside the combobox | Phase 2 | [08-inline-creation.html](mockups/08-inline-creation.html) | Uses `POST /api/work-streams`; surfaces duplicate & archived-name refusal inline. |
| 09 | Voice Dispatch selection | **A**: In-modal voice strip + standard VoiceCard ambiguity roster | Phase 2 | [09-voice-dispatch-selection.html](mockups/09-voice-dispatch-selection.html) | Uses `voice-form-targets.ts` + local open-stream match across pages; rejects archived/ambiguous silently changing draft. |
| 10 | Ensemble Dispatch | **A**: Shared top compose field + wave membership line in Plan preview | Phase 2 | [10-ensemble-dispatch.html](mockups/10-ensemble-dispatch.html) | Persists initial `workStreamId` on ensemble launch context for first wave, retries & replacements. |
| 11 | Move picker | **A**: Anchored searchable popover with immediate move + inline error | Phase 2 | [11-move-picker.html](mockups/11-move-picker.html) | Uses `UpdateTaskFieldsSchema.workStreamId` (any status) + open pagination; handles stale archived target refusal. |
| 12 | Backlog | **A**: Footer metadata chip + bulk Move shortcut in sticky selection bar | Phase 2 | [12-backlog.html](mockups/12-backlog.html) | Applies filter to Queued and Hibernated; selection bar opens Move picker or Bulk edit. |
| 13 | Bulk edit | **A**: Standard BulkRow in Triage group with searchable stream combobox | Phase 2 | [13-bulk-edit.html](mockups/13-bulk-edit.html) | Uses `BulkUpdateTasksSchema.workStreamId` (`Leave as is` / `null` / open id) with atomic rejection. |
| 14 | Work streams page | **D**: Single scrolling page with collapsible Completed section below Open | Phase 2 | [14-work-streams-page.html](mockups/14-work-streams-page.html) | Uses paged `GET /api/work-streams?status=open` + Default counts + on-demand repo/status counts. |
| 15 | Completed history | **B**: Expandable accordion rows revealing archived task history | Phase 2 | [15-completed-history.html](mockups/15-completed-history.html) | Adds Phase 1 `GET /api/work-streams/:id/tasks?cursor=...` on-demand history read (D29) + `POST /:id/reopen`. |
| 16 | Create and edit | **A**: Compact Orca modal with live chip preview & labelled 6-swatch picker | Phase 2 | [16-create-and-edit.html](mockups/16-create-and-edit.html) | Uses `POST /api/work-streams` and `POST /api/work-streams/:id/update`; surfaces 50-open cap & archived name refusal. |
| 17 | Delete | **A**: State-aware modal with actionable reference cards & Archive handoff | Phase 2 base, Phase 3 refs | [17-delete-work-stream.html](mockups/17-delete-work-stream.html) | `DELETE /api/work-streams/:id` returns structured refusal reason (`has_history` vs `referenced` with mission/source descriptors). |
| 18 | Mark complete | **A**: Structured single-sheet modal (Backlog choice + Optional close + Stale refresh) | Phase 2 | [18-mark-complete.html](mockups/18-mark-complete.html) | Uses fresh dialog projection with revision/fingerprint guard + `POST /:id/complete` + partial failure report. |
| 19 | Reopen notice | **A**: Bottom-right Orca status card (left stream accent + Filter + Dismiss) | Phase 2 | [19-reopen-notice.html](mockups/19-reopen-notice.html) | Driven by one-time auto-reopen reason on `work_stream_upsert`; click-to-dismiss, selectable copy, Tab Dismiss. |
| 20 | Invalid filter notice | **A**: Unified Orca status card matching Reopen notice + contextual remedy | Phase 2 | [20-invalid-filter-notice.html](mockups/20-invalid-filter-notice.html) | Operator note: ensure `View in Completed` and `Dismiss` buttons have clean spacing and never overlap at any width. |
| 21 | Display settings | **A**: Standard `DISPLAY_ITEMS` checkbox + live `SessionTile` preview | Phase 2 | [21-display-settings.html](mockups/21-display-settings.html) | Live preview renders View 03 Option B neutral hairline tag. |
| 22 | Top bar & left-rail display settings | **A**: Always-on 44px rail on Fleet (zero extra Top bar toggle) | Phase 2 | [22-topbar-display-settings.html](mockups/22-topbar-display-settings.html) | Companion surface (`TopbarPanel.tsx`); Fleet search description notes hiding Search keeps 44px rail visible. |
| 23 | Feature flag control | **A**: Standard Preview feature row with exact Off-state assurance | Phase 1 | [23-feature-flag-control.html](mockups/23-feature-flag-control.html) | `work-streams` entry at `stage: "preview"` in `FEATURE_FLAGS`; preserves memberships when switched off. |
| 24 | Command palette | **A**: Standard Jump to / Do groups + Work stream kind chip & attention hoist | Phase 2 nav, Phase 3 provider | [24-command-palette.html](mockups/24-command-palette.html) | Pure provider over App catalogue (loaded open pages); Phase 2 adds page + New, Phase 3 adds `Filter to <stream>`. |
| 25 | Recurring mission editor | **A**: Shared Work stream combobox beside Repo + inline archived-reference warning | Phase 3 | [25-recurring-mission-editor.html](mockups/25-recurring-mission-editor.html) | Extends schedule template `workStreamId`; retains archived reference visibly with warning. |
| 26 | Schedule detail | **A**: Header chip in `.rm-detail-chips` + attention banner on archived reference | Phase 3 | [26-schedule-detail.html](mockups/26-schedule-detail.html) | Covers `ScheduleDetail.tsx` and `ArchivedScheduleDetail.tsx` with Reassign / View stream recovery links. |
| 27 | Task source settings | **A**: Shared Work stream field inside each source's Task defaults + reassignment highlight | Phase 3 | [27-task-source-settings.html](mockups/27-task-source-settings.html) | Extends `TaskSourceDefaultsSchema` (GitHub + Jira); retains stream on disabled sources; highlights on Delete jump. |
| 28 | Modv2 launcher | **A**: Optional searchable Work stream step after Repo + summary token | Phase 3 | [28-modv2-launcher.html](mockups/28-modv2-launcher.html) | Windowed 8-row filterable step (`Default` first, 1 Enter skips) + `stepSummary` token + narrow-column wrap. |
| 29 | Home draft and approval | **A**: Explicit `Work stream:` line in `draftSummaryText` + stale refusal recovery | Phase 3 | [29-home-draft-and-approval.html](mockups/29-home-draft-and-approval.html) | Keeps 4-option `askPages` dialog + `run-gate` preview; aborts cleanly if target archived before confirm. |
| 30 | CLI listing | **A**: Flexible `STREAM` column beside `TASK` + watch header filter pill | Phase 3 | [30-cli-listing.html](mockups/30-cli-listing.html) | Adds `mctl ls --stream`, `STREAM` column (`-` for Default), `-o wide`, `--no-color`, and `--watch` header filter. |

### 6. API, MCP and `mctl`

**Routes (Phase 1).** All mutations are parsed with `parseBody` and limited to operator callers
(D12):

- `GET /api/work-streams?status=open&cursor=…` (open by default, at most 50 per page)
- `GET /api/work-streams?status=archived&cursor=…` (at most 20 per page)
- `GET /api/work-streams/:id` for a specific stream (including one outside the snapshot), plus dialog projection data (open sessions, blockers, touched repositories, revision fingerprint)
- `GET /api/work-streams/:id/tasks?cursor=…` for on-demand paged task history (task id, title, repositories, terminal status, timestamps) powering the expandable Completed accordion rows (D29, View 15 Option B) while keeping task lists out of the bounded 72 KiB reconnect snapshot
- `POST /api/work-streams`
- `POST /api/work-streams/:id/update` (name, colour)
- `POST /api/work-streams/:id/complete`, with the dialog's choices: `backlog: "move-to-default" | "cancel"` and `closeSessions: boolean`, plus snapshot revision fingerprint
- `POST /api/work-streams/:id/reopen`
- `DELETE /api/work-streams/:id` (returns structured refusal details for `has_history` or `referenced` with mission/source descriptors for View 17 Option A)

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
  - filtering via the 44px left-column swatch rail and its 228px hover/focus flyout shows only the
    stream's cards with the subtle Board context strip, resident cards stay, the active filter
    survives a reload, and the top bar stays clean;
  - a hidden needs-you session is counted on the left rail and in the flyout (including off-page
    attention beyond 50);
  - the neutral hairline card marker (View 03 Option B) shows under All and not while filtered.
- **`work-stream-dispatch.spec.ts`:** creating a stream inline inside the Dispatch combobox
  popover (View 08 Option A), and the filter preselection in the paired Repo | Work stream row
  (View 07 Option A).
- **`work-stream-move.spec.ts`:** moving a running session via the session toolbar overflow menu
  / card context menu into the anchored Move picker (View 11 Option A) while confirming Session
  detail renders no work stream chip (D28, View 06 None), and moving backlog cards through the
  selection bar / bulk edit.
- **`work-stream-complete.spec.ts`:**
  - Mark complete is disabled with its reason while a task runs;
  - with only backlog left, the single-sheet dialog (View 18 Option A) requires Move or Cancel,
    and offers to close open sessions;
  - the stream leaves the left rail, appears in the collapsible Completed section on the single
    scrolling Work streams page (View 14 Option D), expands to show archived task history
    (View 15 Option B), and can be reopened.
  - Each new modal calls `expectContentClearsBorder`.
- **`work-stream-reopen.spec.ts`:** requeuing a finished task of an archived stream brings the
  stream back with its bottom-right Orca status card (View 19 Option A) and non-overlapping
  Dismiss / Filter controls.

**Definition of done:** the repository's usual gates (`typecheck`, `lint`, `konsistent`,
`build`, `smoke`, `test:e2e`). Run only affected unit and browser tests locally. CI runs the full suites.

## Phases

0. **Mock-ups for review (D22, D23) - Completed 2026-12-21.**
   - Produced five distinct Orca Dark & Light designs for every affected view (ten for View 01
     after adding five thin left-column alternatives per Jordan's review), covering all 28
     inventory views plus two discovered companion surfaces (30 views total) under git-ignored
     `docs/mockups/work-streams/`.
   - Collected Jordan's explicit pick for all 30 views via `request_input`, extracted only the 30
     self-contained winners to `docs/plans/work-streams/mockups/`, rewrote Section 5 and
     reconciled the API/phase guides (D27-D29), and updated all three waiting backlog tasks to
     name their exact mock-up files and acceptance criteria.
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
