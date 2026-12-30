# Work streams

Work streams let you group related tasks and sessions across repositories into named, colour-coded streams without changing your Fleet layout or hiding fleet-wide attention.

Work streams is on by default behind the **Work streams** (`work-streams`) flag under **Settings -> Feature flags -> Advanced**. Turning the flag off hides all Work streams UI surfaces while keeping stored `tasks.work_stream_id` assignments intact in SQLite.

## Fleet switcher and filtering

When **Work streams** is enabled, Fleet displays an always-on 44px left-column swatch rail on the left edge of the workspace. Hovering or focusing the rail opens a 228px flyout overlay over the canvas edge with zero layout shift. The collapsed rail reserves a matching top open-count header and search trigger so **All streams**, **Default**, and every visible stream swatch keep their vertical position when the flyout opens (including when more than seven open streams are present and the active stream is pinned into the seventh slot). **New stream** and **Manage** sit at the bottom of both. While the closed Copilot console's tab shows on the window's bottom edge, they rise above it, and drop back when the tab is gone. In a short window the swatches scroll so these two controls stay in view.

The rail and its flyout offer:

- **All streams**: shows the entire Fleet. Non-Default Board session cards display a neutral hairline tag with a coloured stream dot controlled by **Settings -> Display -> Board cards -> Work stream**; non-Default queued Backlog and Hibernated cards also display this footer stream tag under All streams.
- **Default**: shows tasks created without a named stream and ad-hoc sessions.
- **Named open streams**: filters Board lanes, Console rail, Backlog, Hibernated tasks, and provisioning, failed-launch, and restoring placeholders to that stream. The Board shows a slim stream context strip with repository count, a resident exemption note, and **Manage** / **Clear filter** actions, plus an empty-stream recovery panel (**Dispatch into <Stream>** and **Show all streams**) when no active sessions match. The Console rail pins a stream header bar above its tone groups and marks the folded rail strip with the stream swatch. Hiding **Settings -> Display -> Top bar & Line -> Search** hides only the top-bar filter box and leaves the 44px Work streams left rail visible.
- **Drilling in from a filtered Board**: the drill-in rail keeps a single-row Back button named with the active stream (`Back to the board (<Stream>)`).
- **Session detail**: no work stream badge or chip is shown on Session detail. Move a running or idle session's task between streams from the session toolbar overflow menu (`More session actions` -> **Move to work stream…**) or from the card/rail right-click context menu.

### Residents and fleet-wide attention

- **Residents are always exempt**: live resident sessions remain visible under every stream filter.
- **Fleet-wide attention stays unfiltered**: the top-bar session counts, Need you figure, Attention Inbox, and idle stalls always reflect the whole fleet regardless of the active stream filter.
- **Cross-stream reveal**: opening a session hidden by the active stream filter (from the Attention Inbox, Residents dock, voice focus, or `mctl open`) switches the window back to **All streams** and displays a dismissible status notice explaining the switch.

## Dispatch, inline creation, Ensemble, and Voice

- **Dispatch and Edit task**: a paired **Repository | Work stream** row at the top of Dispatch lets you pick Default or any open stream, or create a new stream inline inside the combobox popover (**New work stream…**) without stacking a second modal. Opening a fresh Dispatch while filtered to an open stream preselects that stream and offers **Reset to Default**. The four-step Guided pass is unchanged.
- **Ensemble Dispatch**: shares the top **Repository | Work stream** row and previews Wave 1 stream membership in the Launch plan strip. Changing the work stream invalidates any prior review fingerprint.
- **Voice Dispatch selection**: when **Voice form fill** is also enabled, Dispatch accepts spoken work stream selection (naming an open stream or resetting to Default) with an in-modal candidate roster for ambiguous matches. See [Voice form fill](voice.md#voice-form-fill-preview) for the form-snapshot privacy boundary and local open/archived resolution rules.

## Moving tasks and Backlog bulk actions

- **Move picker**: anchored searchable popover (`Move task to…`) reachable from the session toolbar overflow menu, session card or rail context menu, and Backlog's sticky selection bar (**Move to stream…**). Tasks can be moved in any status, and Backlog bulk moves apply atomically.
- **Bulk edit**: **Edit N tasks…** includes a **Work stream** row under **Triage** with a searchable combobox (`Leave as is`, `Default (clear stream)`, or any open stream) and a live mixed-values summary.
- **Cost**: a task's recorded cost follows it to its new stream, including what was spent before the move. Deleting the task leaves the cost with the stream it was last in. See [Cost summaries](database-and-migrations.md#cost-summaries).

## Managing Work streams (`#/work-streams`)

Open the **Work streams** page from the left rail's **Manage** control, a filtered Board strip, an invalid-filter notice, or the command palette (`⌘K` -> **Work streams** or **New work stream…**):

- **Default summary**: displays active, backlog, hibernated, and done counts for unassigned work with a quick **Filter** button.
- **Colors**: work streams use an 18-color named palette (Coral, Crimson, Amber, Gold, Bronze, Sand, Lime, Emerald, Mint, Sage, Cyan, Sky, Cobalt, Indigo, Orchid, Rose, Mauve, and Slate) organized as three six-color families. The Create/Edit modal renders all 18 labelled pills in a 3x6 grid with 2D arrow-key navigation, while inline creation inside the Work stream combobox renders a compact 6x3 swatch grid with the selected color name shown beside the field label. Light skins automatically deepen the swatches through `--ws-color-*` tokens so every color stays legible in every theme while preserving the canonical stored hex value. All six original colors remain intact, and repository group colors (`REPO_PALETTE`) remain separate so existing repository colors do not shift.
- **Open work streams**: paged list (manual creation and manual reopening enforce a 50-open-stream cap, while automatic reopening on task resume is exempt so more than 50 open streams remain accessible via pagination and the rail's `+N` overflow) with touched repositories, completion progress bar, attention badges, and **Filter**, **Edit**, **Complete**, and **Delete** actions. **Complete** is disabled with a breakdown tooltip while running, dispatching, or hibernated tasks exist.
- **Mark complete**: fetches live readiness from `GET /api/work-streams/:id`. Remaining backlog tasks require an explicit, unselected choice (**Move N tasks to Default** or **Cancel N backlog tasks**). Open sessions whose tasks are already finished offer an opt-in **Close N open sessions (Complete & close)** checkbox. Stale snapshots prompt an inline **Refresh state**.
- **Delete**: never-used streams confirm permanent removal; streams with task history refuse deletion and offer **Mark complete instead**; streams still selected by recurring missions (active, paused, or archived) or task sources (active or disabled) refuse deletion atomically with direct **Reassign ->** links so references are never silently redirected to Default. Unreadable saved configurations fail closed.
- **Completed work streams**: collapsible section below Open with expandable accordion rows that fetch archived task history on demand (`GET /api/work-streams/:id/tasks`) and offer **Reopen**.

## Agents, MCP, and `mission_settings`

- **`create_task` (`workStream`)**: accepts `"inherit"`, `"default"`, or an open work stream id (`ws_...`). When omitted, a task-bound caller inherits its own task's stream (auto-reopening an archived stream on inheritance); unbound callers create in Default. Explicit selection requires the `work-streams` flag and refuses archived, unknown, or malformed ids. Caller identity comes strictly from the session bound to the request, never from a caller-supplied parent task id.
- **`list_work_streams`**: read-only MCP tool returning Default once on the first page followed by open work streams paged at 50 rows with cursor support beyond the 50-open manual cap.
- **`list_tasks` and `get_task`**: include `workStreamId` when `work-streams` is enabled and omit it when off. `list_tasks` accepts `workStreamId` (`null` / `"default"` for Default, or `ws_...` for a named stream) and rejects mismatched cursors.
- **`create_work_stream`**: creates an open stream with a `name` and an optional palette `color` when the preview is enabled. Returns the new stream, including its id. The same name and open-stream limit rules apply as in the dashboard. Duplicate names are refused with the existing stream id, including when that stream is archived. No session-control grant is needed.
- **`move_tasks_to_work_stream`**: moves 1 to 100 distinct existing `taskIds` to an open `workStream` id or `"default"` with the preview enabled. Like the dashboard move picker, it changes membership for only the selected tasks. Each task keeps its work unit and session binding, and other tasks in the same work unit stay in their current streams. Backlog, dispatching, running, hibernated, and finished tasks are eligible, including finished tasks absent from the live board. Resident tasks stay in Default, and voice practice manages its own tasks. No session-control grant is needed.
  - Results follow input order. `moved` records a change, `already_there` leaves the task untouched, `not_found` means the task id is unknown, and `refused` includes a reason. An unknown or archived destination refuses each existing task without changing membership. Eligible moves in a batch commit together and appear on open dashboards via their usual live updates. The response has `ok: true` when at least one task moved or was already there.
- **`update_task`**: edits backlog task fields. Use `move_tasks_to_work_stream` for a stream assignment after creation.

The dashboard remains the operator interface for renaming, archiving, reopening, and deleting work streams.
- **`mission_settings`**: exposes `taskSources.<targetId>.defaults.workStreamId` while `work-streams` is enabled with live open choices plus Default.

## Recurring missions and task sources

- **Recurring missions**: the mission editor places the shared **Work stream for future runs** combobox beside **Repository**. Changing it invalidates the cadence preview. Mission detail displays the stream chip in `.rm-detail-chips` and under **Configuration**. If the saved stream was archived, the editor and detail retain the reference visibly with an amber warning (keeping it auto-reopens the stream on the next run) and offer **Reassign in Edit** and **View stream** recovery actions. Prior runs are never retargeted.
- **Task sources (GitHub Issues and Jira)**: both source editors include **Default work stream** under **What a swept task looks like**. The selection is retained while a source is disabled or while the preview flag is off, and auto-reopens an archived target when the source imports a task. Opening a source from a **Delete** refusal highlights that source card with a **Needs reassignment** badge and inline guidance.

## Command palette, command line, and headless launcher

- **Command palette (`⌘K`)**: registers a dynamic `Work stream` provider (Tab-filterable under **Jump to**) over loaded open pages with `Filter to <stream>` rows (swatch diamond, amber needs-you count hoisted first, active count, active-filter check), `Filter to Default`, and `Filter to All streams` when filtered.
- **`mctl` CLI**: supports listing, filtering, watching, dispatching, opening, and tab-completing work streams when the preview is enabled; see [CLI](cli.md#mctl-ls) for flags, columns, watch behavior, and exit codes.
- **Headless launcher and home draft approval**: the step launcher inserts a searchable 8-row windowed **Work stream** step after **Repo** (defaulting to Default so one Enter skips it) and appends a chosen stream to the summary line. Home draft summaries and `run_task` previews print an explicit `Work stream:` line directly under `Repo:`, keep the 4-option confirmation dialog, and abort cleanly with recovery choices (**Pick another open stream**, **Switch to Default**, **Cancel**) if the target stream was archived before confirmation.

## Notices and URL behavior

- Each browser window keeps its own stream filter in the hash (`#/fleet?stream=<id|default>`).
- Navigating to an archived, deleted, or unknown `?stream=` link clears only `stream` (preserving any `session` or `task` deep-link parameter) to return the window to **All streams** and shows a bottom-right status notice (**View in Completed** when archived, plus a Tab-reachable **Dismiss**). Transient fetch errors keep the requested filter intact.
- When a task resumes or inherits an archived stream, the daemon automatically reopens that stream and emits a live **Reopen notice** with **Filter to <Stream>** and click-anywhere dismissal (text remains selectable).

## Related docs

- [Feature flags](feature-flags.md#work-streams)
- [Event stream](event-stream.md#work-streams)
- [User interface](ui.md)
- [Voice addressing](voice.md)
