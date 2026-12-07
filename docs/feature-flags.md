# Feature flags

The flag core stores one set of operator choices for this machine. The registry includes
[Agent environment](configuration.md#agent-environment),
[Bug Fix Inspector](residents.md#built-in-residents),
[Resident active hours](residents.md#active-hours),
[Automatic PR branch updates](inspector-and-shipping.md#automatic-pr-branch-updates-preview),
**Headless mode** (`headless-mode`), [Claude Code launcher](headless-mode.md#the-v2-mods-launcher-preview) (`modv2-launcher`), [Claude Code keyboard shortcuts](headless-mode.md#keyboard-shortcuts-preview) (`modv2-keys`), [Pi headless mode](headless-mode.md#pi-sessions) (`pi-headless`), **Hibernate tasks** (below), [Task shaping](task-shaping.md),
[Shaper sign-in](task-shaping.md#a-shaper-that-signs-in) (`shaper-sign-in`),
[Session control requests](sessions.md#when-a-session-asks-for-control),
[Fold the drawer's Profiles](residents.md#the-residents-drawer),
[Resident names on cards](residents.md#finding-a-resident) (`resident-card-names`),
[Ask without stopping](sessions.md#asking-without-stopping) (`async-input`),
[File plan decisions](sessions.md#filed-plan-decisions) (`filed-plan-decisions`),
[MCP call attribution](work-units.md#the-launch-environment) (`work-unit-id`),
[Awaiting background work](sessions.md#sessions-awaiting-a-background-process-preview) (`session-awaiting`),
[Reports and inbox upgrades](attention-and-alerts.md#one-name-for-an-agent) (`inbox`),
[Unified split inbox](attention-and-alerts.md#unified-split-inbox-preview) (`inbox-split`),
[Stalled section in Idle](attention-and-alerts.md#stuck-rows) (`idle-stalled`),
[Voice addressing](voice.md) (`voice`),
[Voice first-preview hold](voice.md#first-preview-hold-preview) (`voice-first-preview-hold`),
[Voice prefix recovery](voice.md#prefix-recovery-preview) (`voice-prefix-recovery`),
[Spoken inbox announcements](voice.md#spoken-inbox-announcements-preview) (`voice-spoken-replies`) and
[Markdown questions](sessions.md#markdown-questions-preview) (`markdown-questions`) as previews.
Settings > Feature flags controls these choices. The ai-conductor integration switch is unchanged.

**File plan decisions** (`filed-plan-decisions`) files a `request_plan_decisions` form instead of
holding its tool call open. It takes effect only while **Ask without stopping** is also on: the
registry has no flag-to-flag dependency, so the one route that decides how an ask waits reads both
flags for every ask, and with either off a plan form blocks exactly as before. A form filed while
both were on stays filed after either is turned off; turning a flag off closes nothing.

**Change pinned plan revision** (`pinned-plan-change`) enables the backlog editor and MCP
[atomic pin change](dispatch-and-backlog.md#change-a-pinned-plan-revision-preview). Turning it off
refuses `planInputChange` and `previewOnly` requests; it does not change saved pins or dependencies.
This release also adds raw `planInputs` and `dependencies` edits to MCP `update_task`, independently
of this flag. Those edits remain subject to authentication and existing task, repository, and
dependency validation. The dashboard task-update endpoint already supported these raw atomic edits.

**Recurring missions through MCP** (`mcp-schedules`) enables `create_schedule`,
`preview_schedule` and `list_schedules`. The daemon gates their authenticated `/mcp/schedules`
entry points on every request. Turning it off does not pause saved missions or change the
existing dashboard API. See [Recurring missions](recurring-missions.md#creating-missions-from-a-session-through-mcp).
`test/mcp-schedules.test.ts` covers tool discovery, validation, persistence and scheduled task
creation; `e2e/specs/mcp-schedules.spec.ts` covers the flag's persisted, live dashboard toggle.

**Reclaim orphaned task worktrees** (`orphaned-worktree-reclaim`) lets automatic worktree
retention return two classes it otherwise holds for ever: disposable task checkouts Git no
longer recognizes, and tasks whose terminal home can be proved absent. It is its own flag rather
than an extension of `seven-day-worktree-cleanup`, because that flag only chooses the retention
window and turning it off still enforces cleanup; a new class of unattended deletion needs an
off switch of its own. Its session policy is protected: a session can read it but not change it.
`MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` evaluates both classes from read-only evidence
whatever the flag says. See [Orphaned task checkouts](worktrees-and-checks.md#orphaned-task-checkouts).

**Return worktree pool slots automatically** (`native-lease-auto-return`) returns a finished
task's native pool slots without waiting out the retention window: at once when every slot is
clean and published, and after the window even when files are left in them, which are archived
first. Without it retention cannot return a warm pool slot at all, because it counts ignored
dependency caches as local work. It is its own flag for the reason `orphaned-worktree-reclaim`
is: it adds a class of unattended return, and the window flag only chooses a duration. Its
session policy is protected. `MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` disables both halves
whatever the flag says. See [Pool slots of finished tasks](worktrees-and-checks.md#pool-slots-of-finished-tasks).
`test/native-lease-auto-return.test.ts` covers both halves against real checkouts, and
`e2e/specs/native-lease-auto-return-flag.spec.ts` covers the persisted, live dashboard toggle.

**Local Inspector** (`local-inspector-opt-in`) exposes the pre-PR workflow stage, its Command
tuning and the Local review setting in GitHub Inspector. It uses the repository workload
independently of the Persona repository access preview. Turning the flag off hides its authoring
controls and skips the stage when a saved workflow reaches it. It is an
[opt-in flag](#opt-in-flags): only its own switch turns it on. Its id moved from
`local-inspector`, now retired, so the upgrade that introduced it switched it off for every
operator, including those on alpha and those who had switched it on, and each turns it on again
by hand. See [Local Inspector Command](workflows.md#local-inspector-command-preview).

## Operator controls

Open **Settings > Feature flags**, directly after Setup. Preview features appear in one
searchable list; filter by name, description, keyword or id. Every click applies immediately
in every open window, with no Save button or restart. A refused write rolls back and shows an
inline error. Preview features are off until enabled individually or through the master switch.
With no preview declared the panel shows its empty state instead of a list.

**Headless mode** (`headless-mode`) enables the Claude Code session control preview. It ships off
until chosen. [Setup and doctor](headless-mode.md) enable the flag, install the mod, and report
problems. `mctl setup --off` disables the flag without uninstalling the mod. With it off, every
`/dispatch/*` route answers 404 and the `home-dispatch-v1` health capability is absent.

`headless-mode` is the only flag for everything headless. The Workflows and Residents tabs and chat
in the [Mission Control pane](headless-mode.md#the-mission-control-pane) are part of it: the residents,
transcript, transcript stream and send routes answer, and `home-dispatch-pane-extras-v1` is listed in
`GET /api/health`, exactly while Headless mode is on. The earlier `headless-pane-extras` preview is
retired: its id is in `RETIRED_FEATURE_FLAG_IDS`, a stored choice for it is ignored and dropped on the
next flag write, and Settings no longer lists it. `test/home-dispatch-routes.test.ts` fails if a
dispatch route answers with the flag off, and `e2e/specs/headless-mode-extras.spec.ts` covers the
live toggle.

**Claude Code launcher** (`modv2-launcher`) adds the v2 mod's first menu and its `start_dispatch`
tool. It needs Headless mode, because both reach the daemon through `/dispatch/*`. The daemon reads
it at registration: it offers the menu to a client that sends `launcherMenu: true` only while the
flag is on, and answers `launcherMenu` with the flag's state, so the mod registers the tool only
then. Turning it off takes effect at the next session start; a tool already registered in a running
session stays until that session ends. v1's dialog launcher is not affected.

**Claude Code keyboard shortcuts** (`modv2-keys`) adds the v2 mod's `ctrl+x` shortcuts, which open
the inbox pane, the launcher, and a numbered session or resident. It needs Headless mode. The daemon
answers `keyboardShortcuts` with the flag's state at registration and on every inbox read, so the
pane follows a toggle on its next poll. While it is off the mod's
shortcut commands say so and run nothing, and the pane draws no keycaps and keeps Running in its
most recently changed order. `mctl setup` turns it on and binds the chords. A command reads the
flag again when it runs, so a toggle applies to the next keypress.

**Pi headless mode** (`pi-headless`) brings the same surfaces to a Pi session you start yourself,
through the Mission Control Pi extension. It needs Headless mode. The daemon reads it at
registration: a Pi session's registration is refused with the flag-off answer while it is off, and
it is also the flag that offers Pi its launcher menu, so Pi has one flag where Claude has two. See
[Pi sessions](headless-mode.md#pi-sessions).

**Hibernate tasks** adds [Hibernate](sessions.md#hibernate-a-task-and-resume-it-later) to a
task session's pause menu. Turning it off hides Hibernate. Tasks already hibernated stay in the
Backlog and can still be resumed, so switching the preview off never strands a conversation.

**Awaiting background work** (`session-awaiting`) lets a session declare, with `report_awaiting`,
that it is idle on purpose while a background process finishes. Turning it off refuses new
declarations and ends every standing wait, so no card is left holding automation it no longer
explains. Clearing a wait, by the session or from the dashboard, keeps working either way.

**Session control requests** (`session-control-requests`) lets a session ask for **Control other
sessions** with `request_session_control`; only a desktop click on the card's Accept grants it.
Turning it off refuses new asks and withdraws every pending card at once, telling each waiting
agent its ask ended without a decision. A grant already given is unaffected.

**Enable all feature flags** opts in to current and future preview features, except opt-in flags, while preserving
individual choices. If you previously switched anything off, enabling it asks: **Keep them
off**, **Turn them on too**, or **Cancel**. Cancel and Escape write nothing. Turning the master
off keeps individually enabled flags on. **Advanced** starts collapsed and contains features
that are on by default, with a count of those switched off. A filter matching only Advanced
opens it. Settings search can toggle individual flags; the master result opens its panel.

Switching on **Alpha updates** at the top of **Settings → Setup** also switches on
Enable all, so an alpha operator gets every current and future preview feature by default,
except [opt-in flags](#opt-in-flags). It is
the same write as the master switch without "Turn them on too": flags you switched off stay off.
Switching alpha off changes no flag, and you can still switch Enable all or any flag off while
on alpha. Alpha is saved first and stays on if that write fails, because the alpha
switch must keep working while the daemon is down. The message below the checkbox says
Enable all could not be switched on and offers **Retry**. That failure survives moving between
Settings categories, and a pending write never locks the alpha switch. A write that gets no
answer within 10 seconds counts as failed, so Retry is never stuck behind a stalled request.

## Definition and resolution

Declare flags in `src/shared/feature-flag-registry.ts`. It exports `FEATURE_FLAGS`,
`RETIRED_FEATURE_FLAG_IDS` and one `<FLAG>_ID` constant for each flag whose gates need to name it
(today `HEADLESS_MODE_FLAG_ID`, `SESSION_AWAITING_FLAG_ID` and `IDLE_STALLED_FLAG_ID`), so a gate imports the id instead
of respelling it. It holds data
only, so a test build can substitute it without replacing logic; a substitute keeps those constants.
Each definition has `id`, `label`, `description`, `stage` and `keywords`. An id is kebab-case,
at most 64 characters. `FeatureFlagId` is derived from the tuple.

The `featureFlags` app_config entry stores `{ enableAll, overrides }`, defaulting to
`{ enableAll: false, overrides: {} }`, with at most 512 boolean overrides. There is no database
migration. `src/shared/feature-flags.ts` owns schemas and all resolution and intent logic.

| Stage | Enable all | Stored choice | Resolved |
| --- | --- | --- | --- |
| preview | off | none | off |
| preview | off | on | on |
| preview | on | none | on |
| preview | on | off | off |
| default-on | either | none | on |
| default-on | either | off | off |

An opt-in preview (`optIn: true`) ignores Enable all: with no stored choice it resolves off.

A stored choice wins over the stage and master switch. Setting one flag always stores its
choice, even if it matches its default. On then off with the master off therefore leaves an
explicit off, which a later master-on keeps. `explicitlyDisabledFeatureFlags` lists known
flags with that stored false for the confirmation dialog.

Resolution never reads the update channel. Opting in to alpha changes flags only through the
dashboard, which follows a successful alpha opt-in with the `{ kind: "master", enabled: true }`
intent below; the daemon still has no reader for the desktop's update preferences. Only Enable
all makes new preview features come on by themselves.

Unknown ids never enable a feature, but their stored choices survive writes, so downgrading
and upgrading does not erase preferences. Retired ids are dropped on the next write and must
never be reused. Otherwise an old choice could disable an unrelated new feature.

### Opt-in flags

Mark a preview `optIn: true` when it must stay off until each operator chooses it, even with
Enable all or Alpha updates on. Its Settings row says so. To switch an existing flag off for
everyone, including operators who had turned it on, give it a new id and append the old one to
`RETIRED_FEATURE_FLAG_IDS`: the old stored choice no longer resolves, and the next write drops
it. Local Inspector (`local-inspector` to `local-inspector-opt-in`) did both.

## Writes and live gates

`GET /api/feature-flags` and `PUT /api/feature-flags` return `{ config }`. PUT accepts one intent:

- `{ kind: "flag", id, enabled }` records a known flag's choice. Unknown ids return 400.
- `{ kind: "master", enabled, enableDisabled? }` sets the master and keeps individual choices.
  With both booleans true it also clears false overrides for known ids, in the same write.
  Unknown choices remain intact. The Settings panel asks before requesting this clearing.

The daemon's `src/server/feature-flags/index.ts` owns persistence and a cache scoped to its
SQLite connection. `getFeatureFlagsConfig` returns an immutable value. Successful writes
update it before notifying listeners. Changes are delivered in commit order: if a listener
makes another choice, every listener receives the first config before the next config.
Each callback receives the immutable config for its change; a fresh read can already see a
newer committed choice. Listener failures are logged without failing the write or stopping
other listeners. A settings restore reloads that same cache and publishes it.

Daemon startup connects `onFeatureFlagsChanged` to Registry once and unsubscribes on shutdown.
Every write through `applyFeatureFlagIntent` and every `reloadFeatureFlags` therefore reaches
open windows through that subscription. Routes and restore code do not publish separately.
Both intent validation and daemon gates use the imported registry. Tests substitute that
module for both readers and writers, rather than supplying a separate route definition list.

Every gate takes effect without a restart:

- `featureEnabled(id)` is the daemon reader. Check it for each new operation.
- `requireFeature(id)` gates a Hono route group, returning 404 with `{ error, feature }` when off.
- `onFeatureFlagsChanged(listener)` lets a watcher or poller start and stop immediately.
  Subscribe and reconcile its initial state, and call the returned unsubscribe on shutdown.
- `useFeatureFlag(id)` reads the dashboard's event-stream config through its provider in App.
  Pure data builders take resolved flags as arguments instead of freezing them at module load.

Disabling a feature prevents new work and hides its surfaces. It deletes no data, consent or
configuration. Each feature documents what it does with work already in flight. The Foreman
worker still never reads SQLite: pass any flags it needs from the daemon. Electron startup
behavior is outside this system.

The `feature_flags` event carries the whole bounded config; identical frames are suppressed.
The snapshot's `featureFlags` hydrates reconnecting windows. Before the first snapshot the
dashboard uses defaults. The `feature-flags` backup domain is optional in older snapshots;
restoring one without it leaves current choices alone. Its surface is `settings`; the persisted id is unchanged.

## Three pull requests per flag

1. Add a `preview` definition. Gate every daemon and dashboard entry point, and subscribe
   long-lived work. Test off and on; the suite's default remains previews off. Document the
   flag in the feature's guide. The first real flag also owes a browser assertion against the
   shipped registry that its Settings row appears and toggling it changes a second window
   without reloading.
2. Change its stage to `default-on`. Untouched installations get the feature, while an
   explicit off stays off. The panel lists this stage under Advanced. Test the default
   behavior without enabling the flag first.
3. Delete the definition and append its id to `RETIRED_FEATURE_FLAG_IDS`. Run typecheck and
   remove each gate and off path it identifies. Remove off-state tests and obsolete flag
   documentation. Stored choices disappear on the next flag write.

Do not skip the default-on release: it gives operators a way to disable a problem before the
feature becomes permanent. Removing a flag makes the feature unconditional by deleting its
gates, not by resolving an unknown id as on.

Session settings through MCP starts as an opt-in preview. Even with all previews enabled, the
operator must turn on **Allow sessions to access Mission Control settings** in **Settings > Trust**
in the desktop app. Trust starts off when there is no saved choice and remains independent of the
rollout flag, including after the flag retires.

A permitted session can change individual flags whose registry entries allow session writes.
For example, setting `featureFlags.idle-rail-section-counts` to `true` updates every open
dashboard. Enable all, override resets, workstation capture flags and flags that confer
authority require an operator. Each new feature flag declares its session policy in the
[flag registry](../src/shared/feature-flag-registry.ts).

## Shipped flags

| Id | Stage | Gates | Guide |
| --- | --- | --- | --- |
| `seven-day-worktree-cleanup` | preview | Seven-day task worktree retention. Off uses the configured window | [Worktrees and checks](worktrees-and-checks.md#task-worktree-retention) |
| `orphaned-worktree-reclaim` | preview | Automatic retention of disposable task checkouts Git no longer recognizes, after archiving their local-only files, and of tasks whose terminal home is proved absent. Off holds both classes as before | [Worktrees and checks](worktrees-and-checks.md#orphaned-task-checkouts) |
| `native-lease-auto-return` | preview | Return of a finished task's native pool slots before the retention window when clean and published, and after it with local files archived first. Off holds them for the window and refuses warm slots as before | [Worktrees and checks](worktrees-and-checks.md#pool-slots-of-finished-tasks) |
| `background-reasoning-effort` | preview | Per-call effort settings for background jobs, Foreman and GitHub Inspector. Turning it off suspends the saved overrides for new calls | [Models](models.md#reasoning-effort-for-background-work) |
| `bug-fix-inspector` | preview | Built-in Bug Fix Inspector profile discovery and new launches | [Residents](residents.md#built-in-residents) |
| `resident-active-hours` | preview | A resident's active hours | [Residents](residents.md#active-hours) |
| `automatic-pr-branch-update` | preview | Automatic PR branch updates | [Inspector and shipping](inspector-and-shipping.md#automatic-pr-branch-updates-preview) |
| `inspector-review-recovery` | opt-in preview | One operator grant per exhausted GitHub pull request | [Inspector review allowance](inspector-and-shipping.md#recover-an-exhausted-review-allowance-preview) |
| `session-settings-mcp` | preview | Let registered sessions find, read and change supported settings | [Discover and edit typed settings](skills-and-settings.md#discover-and-edit-typed-settings) |
| `headless-mode` | preview | Dispatch from a Claude Code terminal session | [Feature flags](#feature-flags) (above) |
| `modv2-launcher` | preview | The v2 mod's first menu (`offerLauncher` for a `launcherMenu` client), the registration answer's `launcherMenu`, and with it the mod's `start_dispatch` tool | [The v2 mod's launcher](headless-mode.md#the-v2-mods-launcher-preview) |
| `modv2-keys` | preview | The v2 mod's `ctrl+x` shortcut commands, the pane's keycaps and launch order, and the registration answer's `keyboardShortcuts` | [Keyboard shortcuts](headless-mode.md#keyboard-shortcuts-preview) |
| `pi-headless` | preview | Whether `POST /dispatch/sessions` accepts a `harness: "pi"` registration, the launcher offer and `launcherMenu` for one, and with them every Pi headless surface | [Pi sessions](headless-mode.md#pi-sessions) |
| `task-shaping` | preview | `/api/shaping` and `/api/shaping/test`, the shaping engine, the Settings > Task shaping category, and the `shaping_config` event and snapshot field | [Task shaping](task-shaping.md) |
| `shaper-sign-in` | preview | Whether a remote shaper whose server carries the `auth` marker may be called, the sign-in routes (`/api/shaping/sign-in`, its callback and `/api/shaping/sign-out`), `signIns` in `GET /api/shaping`, and the `shaping_sign_ins` event and snapshot field. While it is off such a shaper is `unavailable` and is not called; while it is on it is still `unavailable` until calls use the sign-in in a later release. The schema accepts the marker either way, so a marked shaper is always a known shaper | [A shaper that signs in](task-shaping.md#a-shaper-that-signs-in) |
| `resident-card-names` | preview | The Resident name with call sign checkboxes in Settings > Display and the profile name they add to a resident's Board card beside its call sign. Off, the card shows the call sign alone and the stored styles are kept | [Residents](residents.md#finding-a-resident) |
| `resident-profiles-fold` | preview | The chevron on the Residents drawer's Profiles heading that folds the launch list | [Residents](residents.md#the-residents-drawer) |
| `session-control-requests` | preview | `request_session_control`'s `/mcp/session-control/requests` routes, the decline route and the inbox Permission card | [Sessions](sessions.md#when-a-session-asks-for-control) |
| `work-unit-id` | preview | `WORK_UNIT_ID` in the environment of an agent started for a task with a work unit, its launch record, and the `work_unit_id` attribute on that session's exported spans ([Telemetry](work-units.md#telemetry)). The id is tracked, never shown in the dashboard. Read once per launch, in `launchWorkUnitId`; work already in flight keeps what it was started with until its next start | [Work units](work-units.md#the-launch-environment) |
| `session-awaiting` | preview | `report_awaiting`'s `/mcp/awaiting` route, the card's deadline track, Idle's Awaiting section, the rail mark and the Conversation band. Switching it off ends every standing wait | [Sessions](sessions.md#sessions-awaiting-a-background-process-preview) |
| `inbox` | preview | Agent reports (`post_report`, the inbox's Reports section with its Mark all read and each report's Mute, the top bar's to read figure, and Settings > Reports with the report guidance and the muted agents), the inbox's Stuck section and `POST /api/sessions/:id/inbox-message`, and the one naming rule on alert titles, inbox row headers, the review modal header and question cards | [Agent reports](attention-and-alerts.md#agent-reports), [Stuck rows](attention-and-alerts.md#stuck-rows), [One name for an agent](attention-and-alerts.md#one-name-for-an-agent) |
| `inbox-split` | preview | The attention inbox's list-and-pane layout: its tabs, one row per question and report, the detail pane drawing each row's existing card, moving on to the next row when the open one is settled, J and K, and the stacked layout below 800 px. Off, the stacked inbox is drawn as before. It stores nothing of its own | [Unified split inbox](attention-and-alerts.md#unified-split-inbox-preview) |
| `idle-stalled` | preview | Idle's Stalled section on the Board and the Console rail, its head count, the card's fact sheet and fixes, and removing the two idle stall rules from the inbox's Stuck section. It also opens `POST /api/sessions/:id/inbox-message`, which the `inbox` flag opens too. Switching it off returns those stalls to the inbox's Stuck section while the `inbox` preview is on (with `inbox` off there is no Stuck section, so they appear in neither); dismissals carry over | [Stuck rows](attention-and-alerts.md#stuck-rows), [UI](ui.md) |
| `voice` | preview | Every voice route (`/api/voice/*` and `/voice/*`, listed in [Voice addressing](voice.md#routes)), the `voice_state`, `voice_roster`, and `voice_card` events, the `voice` and `voiceCards` reconnect snapshot fields, the speech model manager, the Settings > Voice category with its roster, the **Call sign** field under Dispatch > Advanced, the **Reference name** field on a resident profile, and the Setup panel's Voice family. A call sign or reference name already saved is kept while the flag is off, and the task and profile routes accept one either way, but it names an agent (in the inbox, cards, alerts, the Away digest and report authors) only while the flag is on. Voice needs `async-input`, `inbox` and `filed-plan-decisions` too; with any of them off it reads as unavailable, and the Setup family's Voice previews row turns them on | [Voice addressing](voice.md) |
| `voice-first-preview-hold` | preview | The `firstPreviewVoicedMs` field of the Always-on listener directive, which makes the macOS listener hold a phrase's first live words, in the transcript overlay and a focused editor's dictation preview, until it holds 300 ms of voiced audio. Final decoding, routing, delivery, Push-to-talk and the overlay's expiry are unchanged. Turning it off or on is a live directive edit that keeps the open microphone | [Voice addressing](voice.md#first-preview-hold-preview) |
| `markdown-questions` | preview | Markdown rendering of a `request_input` question's body on the review card, in the attention inbox and in the conversation's question entries. The agent-facing rule asking for Markdown `context` is not gated | [Sessions](sessions.md#markdown-questions-preview) |

`test/feature-flags.test.ts` checks every shipped definition against the id rules.
`e2e/specs/feature-flags.spec.ts` covers the shipped rows, and
`e2e/specs/task-shaping-flag.spec.ts` is Task shaping's own browser assertion: its row appears,
a toggle reaches a second window without a reload, and the `/api/shaping` gate follows it.
`e2e/specs/inbox-flag.spec.ts` checks that the `inbox` row appears off, that a toggle is stored
and reaches a second window without a reload, and that the panel's filter finds it.
`e2e/specs/inbox-display-name.spec.ts` checks the names the flag changes: the inbox row, the review
modal header, the question card, an alert's title, and a resident's board colour.
`e2e/specs/markdown-questions.spec.ts` checks that a bulleted context renders as list items on the
review card, in the inbox and in the conversation, that a path inside it still opens Files, and that
switching the flag off brings back the plain paragraph.
`e2e/specs/reports-inbox.spec.ts` checks agent reports: a report posted on the tool's channel
reaches the inbox and the to read figure, opening it changes no figure, Mark read clears it, a
replacement shows once with its note, the session never turns amber, and nothing shows with the
flag off.
`e2e/specs/inbox-split.spec.ts` checks the unified split inbox: one row per question and report,
the selected row's card in the pane, the next row opening after an answer and a Mark read, J,
the tabs, the stacked layout below 800 px, and the stacked inbox returning with the flag off.
`e2e/specs/inbox-stuck.spec.ts` checks the Stuck section: a stalled session's row, its count in
**to answer**, Continue reaching the agent, Mark done opening the Complete dialog, the row leaving when the session works,
Dismiss holding across a reload, and a queue-only row without Mark done.
`e2e/specs/task-shaping-settings.spec.ts` covers its Settings category, which follows the flag
in every open window.
`e2e/specs/reports-noise-controls.spec.ts` checks the report noise controls: guidance saved in
Settings > Reports is what the guidance route answers, a muted agent's row and to read count go
and its next report raises no notification, Unmute brings the row back, Mark all read clears what
was listed, and a notification raised before a mute still opens its report.
`e2e/specs/voice-flag-and-settings.spec.ts` checks the `voice` row, its Settings category and Setup
family, and the voice state reaching the mode line. `e2e/specs/voice-call-sign.spec.ts` and
`e2e/specs/voice-reference-name.spec.ts` check that the Call sign and Reference name fields appear
with the flag and that the roster lists what they set.

A Settings category behind a flag declares it as `flag` in `SETTINGS_CATEGORIES`, and
`settingsCategoryAvailable(id, flags)` is its one gate for the rail, the page, settings search
and the palette.

## Persona repository access

The `persona-repository-access` preview enables the Persona editor control and repository
review dispatch. If the preview is off when a queued or retried read-enabled reviewer is
dispatched, the run blocks before that reviewer can access the checkout. Published grants
and audit history remain readable. Publish a new workflow version after granting or
removing read access. [Workflow instructions](workflows.md#give-a-persona-read-access-to-the-submitted-checkout)
