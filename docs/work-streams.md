# Work streams

Work streams let you group related tasks and sessions across repositories into named, colour-coded streams without changing your Fleet layout or hiding fleet-wide attention.

Work streams is a preview feature behind the **Work streams** (`work-streams`) flag under **Settings -> Feature flags**. Turning the flag off hides all Work streams UI surfaces while keeping stored `tasks.work_stream_id` assignments intact in SQLite.

## Fleet switcher and filtering

When **Work streams** is enabled, Fleet displays an always-on 44px left-column swatch rail on the left edge of the workspace. Hovering or focusing the rail opens a 228px flyout overlay over the canvas edge with zero layout shift:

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

## Managing Work streams (`#/work-streams`)

Open the **Work streams** page from the left rail's **Manage** control, a filtered Board strip, an invalid-filter notice, or the command palette (`⌘K` -> **Work streams** or **New work stream…**):

- **Default summary**: displays active, backlog, hibernated, and done counts for unassigned work with a quick **Filter** button.
- **Open work streams**: paged list (manual creation and manual reopening enforce a 50-open-stream cap, while automatic reopening on task resume is exempt so more than 50 open streams remain accessible via pagination and the rail's `+N` overflow) with touched repositories, completion progress bar, attention badges, and **Filter**, **Edit**, **Complete**, and **Delete** actions. **Complete** is disabled with a breakdown tooltip while running, dispatching, or hibernated tasks exist.
- **Mark complete**: fetches live readiness from `GET /api/work-streams/:id`. Remaining backlog tasks require an explicit, unselected choice (**Move N tasks to Default** or **Cancel N backlog tasks**). Open sessions whose tasks are already finished offer an opt-in **Close N open sessions (Complete & close)** checkbox. Stale snapshots prompt an inline **Refresh state**.
- **Delete**: never-used streams confirm permanent removal; streams with task history refuse deletion and offer **Mark complete instead**.
- **Completed work streams**: collapsible section below Open with expandable accordion rows that fetch archived task history on demand (`GET /api/work-streams/:id/tasks`) and offer **Reopen**.

## Notices and URL behavior

- Each browser window keeps its own stream filter in the hash (`#/fleet?stream=<id|default>`).
- Navigating to an archived, deleted, or unknown `?stream=` link clears only `stream` (preserving any `session` or `task` deep-link parameter) to return the window to **All streams** and shows a bottom-right status notice (**View in Completed** when archived, plus a Tab-reachable **Dismiss**). Transient fetch errors keep the requested filter intact.
- When a task resumes or inherits an archived stream, the daemon automatically reopens that stream and emits a live **Reopen notice** with **Filter to <Stream>** and click-anywhere dismissal (text remains selectable).

## Related docs

- [Feature flags](feature-flags.md#work-streams)
- [Event stream](event-stream.md#work-streams)
- [User interface](ui.md)
- [Voice addressing](voice.md)
