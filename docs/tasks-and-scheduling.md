# Tasks, queues, and schedules

Tasks are Mission Control's durable units of requested work. They can be filed by an
operator, imported by a task source, created from a recurring mission, or commissioned by
automation. A task may point at the session executing it, but that pointer represents the
current execution, not its complete history.

MCP backlog creation with explicit task configuration uses `POST /mcp/v3/tasks`; older
selector-only and current-repository clients retain `/mcp/v2/tasks` and `/mcp/tasks`.
The MCP `update_task` tool uses the token-guarded `/mcp/tasks/:id/update` route. Its shared
field schemas and update handler reuse dashboard validation, repository canonicalization,
workflow selection checks, and `TaskManager.update`. MCP updates additionally require the
task to remain in the backlog through the final write. These tools create and edit ordinary
backlog tasks; they do not create recurring-mission schedules or launch agents.
The MCP `cancel_task` tool posts a validated task id to the token-guarded `/mcp/tasks/cancel`
route and delegates to `TaskManager.cancel`, the dashboard's cancellation owner. Both can
cancel tasks without a session id, including stranded `running` rows and saved tasks that have
aged out of the live Registry, through the same cleanup reservation, archive, and resource
checks as live tasks. Completed (`done`) tasks are refused with HTTP 409 so shipped history
cannot be rewritten as cancelled. It stops task-launched agents, preserves archives, and cleans up owned
resources; assigned tasks do not kill an existing operator session. A cleanup refusal returns
an error (HTTP 409 on both `/mcp/tasks/cancel` and `/api/tasks/:id/cancel`) and keeps remaining
resources tracked. Cancellation retains the task record, which can then be removed with
`delete_task`.
The MCP request has a 30-second deadline. A timeout or lost connection reports an unknown
outcome because daemon cancellation may still finish; use `get_task` before retrying.

The MCP `delete_task` tool posts a validated task id to the token-guarded `/mcp/tasks/delete`
route and delegates to `TaskManager.remove`, the same owner used by dashboard deletion.
Both can remove finished tasks after they age out of the live Registry. Active tasks are
refused, and archive preservation and resource cleanup precede durable removal and
the existing `task_remove` event. The event is published for a stored task the Registry has
already evicted from memory too, so a subscriber still holding it, such as the voice roster,
lets it go at once.

The read-only MCP `list_tasks` and `get_task` tools use
`POST /mcp/tasks/list` and `POST /mcp/tasks/get` routes. POST carries validated query bodies;
these routes perform no task mutations. Their access contract is defined in
[MCP task reads](security.md#mcp-task-reads). Reads use
SQLite task records rather than the live Registry, so completed tasks remain discoverable after
restart. Listing reuses the durable reader's historical normalization, filters saved task facts,
and returns bounded pages ordered by descending creation time and ID. The cursor carries the
last ordering key and a digest of the filters; it does not depend on the anchor row still existing.
The current implementation reads and normalizes the durable task collection before paging;
`limit` bounds the response, not the storage scan. See the [MCP reference](sessions.md#review-channel-mcp)
for filters and compact/full response options.

The [task manager](../src/server/tasks.ts) owns task operations and dispatch integration.
The [queue manager](../src/server/queue.ts) provides work-queue state. Recurring missions
are managed through the [schedule manager](../src/server/schedules/manager.ts) and its
[loop](../src/server/schedules/loop.ts). The daemon composes these services in
[`src/server/index.ts`](../src/server/index.ts), where they share the Registry and its
event publication path.

Foreman can act as a separate, HTTP-only worker that helps progress queued work. It never
writes SQLite directly; its [worker](../src/server/foreman/worker.ts) calls daemon routes
like another client. This keeps task and queue persistence within the daemon boundary.

Read [Dispatch, backlog, and task sources](dispatch-and-backlog.md), [Recurring missions](recurring-missions.md),
and [Work queues and backlog autopilot](work-queues.md) for user-facing behavior. The
binding and cleanup rules remain in the [tasks and worktrees contract](agent-guides/architecture.md#tasks-and-worktrees).

After SDK restoration and the first completed session observation, unchanged running tasks
that were inherited with a missing session binding settle as failed with a session-ended reason. Discovery can rebind a
live agent before that check. SDK-owned work, provider-owned Pipeline runs, durable terminal
handoffs, and pending local-plan recovery retain their existing ownership. Settlement keeps
worktrees and their resource records for the existing cleanup and retention policy.

A running task with no attached session and no Pipeline run or commission owning it is a
**lost task**: nothing will finish it, so only the operator can close it. While any exist, the
fleet pulse in the topbar shows a red **lost** segment with their count on every page.
Clicking it opens a card that explains the state and offers **Open Sitrep**; Sitrep's
keyboard shortcut works too. The segment disappears when the last lost task is cancelled or
settled.

Sitrep lists lost tasks first, under **Lost tasks**, including provisional gaps that cannot
yet be settled. Each row shows how long ago the task was dispatched and whether it still holds
a worktree, and offers a confirmed Cancel action using the same task owner as `cancel_task`.
With more than one lost task, **Cancel all** cancels each in turn after one confirming click
and reports any refusal by task. Sessionless tasks a Pipeline run still owns are listed apart,
under **Pipeline runs without sessions**, and do not raise the topbar segment. Cancellation
errors remain visible in the panel; the copied Markdown report includes both lists. The
[lost-task predicate](../src/shared/session.ts) is shared by the topbar, Sitrep and the
report, so the count and the lists cannot disagree.

The [shared task-status policy](../src/shared/task-status.ts) defines whether each
`TaskStatus` is active. Provisioning (`dispatching`) and execution (`running`) are active;
`backlog`, `hibernated` and terminal statuses are not. `hibernated` is not terminal either: the
operator can resume its conversation or close it without resuming (see
[Hibernate a task](sessions.md#hibernate-a-task-and-resume-it-later)). Lifecycle guards use `isActiveTask`, and SQL
readers use its derived `ACTIVE_TASK_STATUSES` list. Adding a status to `TASK_STATUSES`
requires an explicit activity decision and an entry in the
[lifecycle contract matrix](../test/task-status-contract.test.ts).

Some consumers deliberately ask a broader question. Schedule overlap, startup loading,
and ensemble submission eligibility include backlog work as well as active tasks; schedule
overlap and startup loading include hibernated tasks too. Merge reconciliation also
considers failed and cancelled tasks that may have shipped; it never touches a hibernated
task. The operator can resume it, mark it done or cancel it. These
consumers compose the active policy with their own cases; they do not redefine it.

## Task-source content refresh

The daemon's existing task-source sweeper drives discovery and optional refresh on the same
cadence. `TaskSourceInstance.keepUpdated` defaults to false. The provider registry owns
`readLinked`, which reads known issue identities outside discovery filters; adapters still
return candidates and never write the database.
GitHub linked reads use at most four concurrent CLI calls. An aborted sweep stops scheduling
queued reads; in-flight calls remain bounded by their individual timeout, and aborted results
are not applied. This reduces serial delays without promising that every batch fits the sweep
deadline.

`task-sources/ingest.ts` records import provenance and a normalized content baseline alongside
creation. `task-sources/sync.ts` selects at most 25 eligible linked tasks by last attempt, performs
three-way content comparison, and prepares adoption or conflict reviews. The pure policy lives
in `shared/task-source-sync.ts`. `task_source_sync` holds task-linked history and is cleaned up
with the task; `task_source_seen` independently preserves deletion suppression. Pushed tasks are
marked as excluded, and legacy links require explicit adoption.

`TaskManager.applySourceContent` waits for titling, checks live task content, assignment and
execution eligibility, then commits the task and its baseline together. Registry publishes the
already-persisted task after commit through the existing task event. Source generation and
content checks refuse changes overtaken by configuration, another review, local edits, or a
launch. Recorded work episodes also exclude a rescheduled task from automatic rewriting.

The existing source view exposes persisted reviews; the versioned resolution route rechecks
source ownership and the exact local/source values shown before applying either choice. No new
worker, scheduler, event channel or browser polling loop is introduced.
