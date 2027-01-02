# Event stream

The dashboard starts from an HTTP snapshot and stays current through one Server-Sent Events
connection. This makes live state a server-owned stream rather than a collection of browser
pollers. The daemon's [`/events` route](../src/server/routes.ts) forwards Registry events;
the React [event-stream hook](../src/web/useEventStream.ts) applies them to the local view.

Events are compact changes such as a session upsert, a session removal, or a catalog update.
The hook handles every known `ServerEvent` variant explicitly. When a version-skewed daemon
sends an unknown event, the hook warns once rather than silently treating it as a supported
state transition.

The result is a clear recovery model: reconnects obtain the server's current snapshot, and
incremental frames keep it current afterward. Detailed resources that would be too large
for the fleet stream are fetched on demand by the views that need them.

For the browser and process boundary, read [Process boundaries](agent-guides/architecture.md#process-boundaries).
For the shared wire types that must evolve with both server and client, use the
[Shared types and events contract](agent-guides/change-contracts.md#shared-types-and-events).
The user-facing dashboard context is in [User interface](ui.md).

A collection may also be bounded by CONSENT rather than by size. `pipelineRuns` - the
projection of an external SDLC engine's work, see [Pipelines](pipelines.md) - is empty on
every fleet that has enabled no repository, which is the shipped configuration: the daemon
emits no pipeline frame, and the browser holds an array it never renders. Enabling a
repository is what starts the traffic, and withdrawing consent retires it through
`pipeline_remove` in the same request rather than on a later tick.

A collection may instead be bounded by a SESSION LIFETIME. `fileCommentThreads` - the
line-anchored comment threads of the [Files workspace](ui.md) - carries every thread the
daemon holds for a session it still knows about, each with its own messages so a thread
renders from one frame rather than needing a second fetch. A thread belongs to exactly one
session and ends with it: when the session is removed its threads are settled to `orphaned`
by UPDATE and leave the collection through `file_comment_thread_remove`, and a throttled
prune finally deletes settled rows whose session is gone. Nothing accumulates.

Two frames carry it. `file_comment_thread_upsert` carries the WHOLE thread - a thread is
read as one picture of one conversation on one line, so a patch could draw a marker whose
state came from one instant and whose replies came from another. `file_comment_thread_remove`
carries only an id, because there is nothing left to draw; for the orphan case it is a
statement about the live collection and not about the row, which survives.

The bound is stated twice and pinned once. Per thread, the anchored quote is capped
(`FILE_COMMENT_QUOTE_MAX`) and the reply list is capped
(`FILE_COMMENT_THREAD_MESSAGE_CAP`), with `messageCount` reporting the true total so a
surface can tell it is looking at a tail and fetch the whole thread from
`GET /api/file-comments/:id`. Per fleet, a review is normally tens of comments and most
sessions have none, so the realistic ceiling is a few hundred threads;
`test/file-comments-sse.test.ts` measures one realistic thread and states the arithmetic.
When a surface needs more than the budget allows, fetch the one thread that is open - never
widen the collection.

Not everything crosses this stream. Detailed or unbounded history - the Ship log's day feed,
Workflow runs, [archives](archives.md) - stays out of both the snapshot and the
incremental frames, and is fetched on demand by the view that owns it. Where the daemon still
needs to say that such a collection moved, it emits a content-free invalidation frame
(`harnesses_config_changed`, `archive_changed`) and the hook keeps a revision counter
that the owning view watches. Those counters are bumped on reconnect as well as on the event,
because a collection that rides no snapshot has nothing for a reconnect to restore.

Settings restore uses a separate invalidation-only frame. After the restore transaction has
committed and synchronous catalog reconciliation has completed, the route emits exactly one
`settings_restored` event containing only `snapshotId`, `restoredAt`, and the initiating
`requestId`. The incremental event is deliberately absent from `LINE_INPUT_EVENTS`: it does not
carry configuration or execution state, and it never causes the Line to refold. The reconnect
snapshot carries only the latest event's same three public scalars as a bounded marker. A fresh
window baselines that marker because it already loaded current settings; a reconnecting window
compares it with the marker from before the stream gap and recovers a missed invalidation.

The request id separates two window behaviors. The initiating window suppresses the notice,
hydrates its UI configuration cache, and reloads. Any other open window records the latest event
and draws a persistent **Reload now** notice without changing Library state or discarding drafts.
If the initiating request's HTTP result was ambiguous, the same request-id ownership check applies
to a changed reconnect marker, so that window hydrates and reloads instead of becoming a peer.
No snapshot payload, setting value, prompt, command, allowlist, or path crosses the event stream.

The loopback HTTP surface is likewise bounded:

| Route | Result |
| --- | --- |
| `GET /api/settings-backups` | Public metadata, compatibility, retention, and last backup status |
| `GET /api/settings-backups/:id/preview` | Digest-bound redacted changes, exclusions, warnings, and blockers |
| `POST /api/settings-backups/:id/restore` | Phase 2 transaction result after exact confirmation and reconciliation |

These routes consume the verified snapshot service. They do not parse snapshot payloads or repeat
digest, preflight, transaction, rollback, or reconciliation logic at the HTTP boundary.

## Pausing

A session's pause rides on the session itself, as `Session.pause` in `session_upsert` and the
snapshot's `sessions`. Its `phase` is what the dashboard shows; its `stopped` says whether any of
the agent's processes are stopped right now, and is what every write gate refuses on, because a
freeze a restart interrupted leaves stopped processes under a `pending` phase. The fleet-wide half (Pause all and the priority session) is the
`pause_state` event, which carries the whole `PauseState` from `src/shared/pause.ts`: two
nullable singletons, so it is bounded by construction. The reconnect snapshot carries the same
value as `pause`, and a snapshot from an older daemon without it reads as nothing paused.
`PauseManager` (`src/server/pause/manager.ts`) is the only writer of both, and the registry
emits `pause_state` only when the state changed. It is deliberately absent from
`LINE_INPUT_EVENTS`, because the Line has no stage for a fleet-wide control.
See [Pause and resume a session](sessions.md#pause-and-resume-a-session).

## Storage health

`storage_health` carries the whole storage aggregate from `src/shared/storage-health.ts`: backup
status per kind, the kept copies with their sizes, the total size, the state directory's last
measurement by category (and its pools, at most `STORAGE_USAGE_POOL_LIMIT`), the volume's free
space, the storage limits it was judged against, and the current problems. The daemon's
`StorageHealthService` recomputes it after every database backup capture and prune, measurement,
volume check that moved, and limits save, and emits the event only when the result changed. The
aggregate is bounded: eight categories, at most 64 pools, and no per-slot sizes, which stay in the
daemon for `GET /api/storage/pool-caches`. While `worktree-evidence-cleanup` is on it has nine
categories, at most ten `otherEntries` and the `removedWorktrees` counts, and is also recomputed when
the flag or what automatic cleanup holds changes. The
reconnect snapshot carries the same value as `storageHealth`, or null before the service has
computed it once, and `GET /api/storage` returns it with the backup config. Settings > Storage
shows whichever of the two arrived last, so its re-read after a write is not hidden by an older
stream value while the stream is down. Each problem's id names one occurrence and is built only from durable
state, so a daemon restart never changes it. See [Backup and restore](sqlite-database.html#backup).

Saving the indexed directories through `PUT /api/repo-index` emits `repo_index_changed`,
carrying only the new index identity: a 16-character hash of the effective directories and
depth limit, also sent as `x-repo-index-identity` on every `GET /api/repos` answer. Each open
window drops the repository list it keeps for the Dispatch picker unless that list answers for
the announced identity, and a Dispatch form already open lets go of it at once and asks again.
`settings_restored` drops the list outright, since a restore can replace the directories too.

The snapshot carries the same `repoIndexIdentity`, which is what a window disconnected during
the save relies on: it never saw `repo_index_changed`, so on reconnect it compares its list
against the snapshot's identity and drops it on a mismatch. A reconnect with nothing changed
keeps the list - a daemon under load drops connections, which is exactly when the picker needs
the list it already has. When the daemon cannot read its index config, the snapshot logs why and
carries `REPO_INDEX_IDENTITY_UNKNOWN` instead of omitting the field: the window drops its list,
since nothing vouches for it, and takes the next real answer.

A repository clone (`/api/repos/clones`, behind the `repository-clone` flag, on by default) emits the
content-free `repo_clone_changed`, carrying only the job's id, each time a job starts, moves, ends
or is swept after a restart. The hook's `repoCloneRevision` counter, bumped on that event and on
every reconnect (jobs ride no snapshot), makes the hook that holds the list re-read the route. A
clone that lands also moves the index, which `repo_index_changed` announces as for a save in
Settings. See [Clone repositories from GitHub](configuration.md#clone-repositories-from-github).

The backup config is not part of that aggregate. Saving it through
`PUT /api/storage/backups/config` emits the content-free `storage_config_changed`, and the
hook's `storageConfigRevision` counter, bumped on that event and on every reconnect, makes each
open Settings > Storage re-read the route. `storage_health` cannot carry that signal: a save
that prunes nothing leaves the aggregate unchanged, so no frame is sent. A re-read replaces only
the fields not edited in that window, and Save sends only the fields edited there.

## Feature flags

`feature_flags` carries `{ config }`, the machine's full `{ enableAll, overrides }` setting.
The reconnect snapshot carries it as `featureFlags`, and `MissionState.featureFlags` is the
only browser owner. `useFeatureFlag` resolves against that state; before a snapshot it uses
defaults. The record is bounded to 512 overrides with ids at most 64 characters, below 40 KiB
when serialized even at the maximum. Identical frames are suppressed by comparing the master
and every override, independent of key order. It is not a `LINE_INPUT_EVENTS` member: no Line
stage consumes flags. Writes and settings restores publish after persistence, without polling.
See [Feature flags](feature-flags.md).

### Card acknowledgments

The snapshot and each `feature_flags` frame replace the optional `whatsNew` list.
An absent list clears the Fleet stack. The daemon sends only released, enabled and
unseen cards, bounded by the shipped registry's 64 KiB budget.

`POST /api/whats-new/:id/ack` accepts any registered card id released in or before
the installed version, even if its feature flag has since turned off. Unknown and
unreleased ids return HTTP 404. The daemon records the id once in
`app_config.ui.whatsNewSeen` alongside other one-time UI acknowledgments. Repeated
requests succeed without duplicating the id. Settings restores preserve this history.

On success the daemon returns `{ ok: true, availableCategory }`. The value of
`availableCategory` is the registered Settings category id if the card has a shortcut
and the current flags allow both the card and its destination. Otherwise it is `null`.
Fleet opens a requested shortcut only if the category matches and the latest confirmed
flags still allow it. While waiting for a fresh snapshot after a disconnect, Fleet
disables shortcuts and skips navigation for replies already in flight.

The initiating window removes the card on HTTP success even while reconnecting.
The daemon also emits `whats_new_seen` with the card id so other windows remove it.
Each window filters confirmed ids out of incoming snapshots and flag updates, even
if an older frame arrives late. Neither event affects the Line.

## Achievements

`achievements` carries `{ view, batch }`: the whole achievements view and the batch that unlocked
in this change, or `null` when only a ladder value moved or nothing new unlocked. Only the
achievements tracker emits it, and only while the `achievements` flag is on. It is not in the
reconnect snapshot. `src/web/achievements/store.ts` is the only browser owner: it reads
`GET /api/achievements` on every snapshot and when a `feature_flags` frame turns the flag on,
replaces the view whole on each frame, ignores a read that an event overtook, and forgets the view
when the flag turns off. Acknowledging a celebration or a digest receipt emits it too, so every
window drops what another showed, and the tracker emits it when a return from Away mode changes
`awayDigestWaiting`. It is not a `LINE_INPUT_EVENTS` member. A stream opened by a caller
carrying an agent's marks (`sessionControlCallerRefusal` in `src/server/session-control.ts`) never
receives it. See [Achievements](achievements.md).

The view's `tourActive` reports the tour window: whether a guided tour is running in any
dashboard. The window is held in the daemon's memory and its changes write nothing, so the tracker
emits the event itself, with `batch` null, when the first tour run starts and when the last one
leaves (finished, exited or expired). A run joining or leaving while another keeps the window
open, and a repeated `started` that only refreshes a run, emit nothing.

## Task shaping

`shaping_config` carries `{ config }`, Task shaping's config view: `caller`, `limits`, `shapers`,
`overrides` and `order`, where each shaper this build understands appears in full and an entry it
cannot run appears only as `{ id, label, unsupported }`. The config also carries `revisions` and
`definitions`: one opaque revision per stored shaper id, and the SHA-256 of each known owner's stored
entry, which the review dialog compares with the hash a launch recorded. An unsupported entry and a
repeat of an id have no definition hash, and an older daemon sends no `definitions`. Its raw stored envelope never leaves the
daemon. The event and the reconnect snapshot's `shaping` field are both behind the `task-shaping`
flag. While it is off, the snapshot has no `shaping` field, no frame carries a config, and nothing
reads the stored shapers; the only frame is `{ config: null }`. That clearing frame is sent when
the flag turns off, so every open window drops the config, and once at daemon start when the flag
is already off. Repeats are suppressed. Turning the flag on sends the current config, so an open
window fills Settings > Task shaping with no reload.
`MissionState.shaping` is the only browser owner, null before the snapshot and while the flag is
off. `wireShapingConfigEvents` in `src/server/shaping/events.ts` is the one bridge, wired once at
daemon start, so every write through the shaping store and every settings restore reaches open
windows through it. Identical frames are suppressed by canonical JSON. The config is bounded by
`SHAPING_LIMITS`, 32 shapers of at most 16 KiB and 128 choices, below 560 KiB serialized at the
maximum. It is not a `LINE_INPUT_EVENTS` member: shapers are read at dispatch, and no Line stage
folds them. See [Task shaping](task-shaping.md#settings).

`shaping_sign_ins` carries `{ signIns }`, shaper sign-in's list: one
`{ id, url, scope, issuer, state, storage, expiresAt, attempt, reason, shapers }` per connection, where
`state` is the connection's status (`signed_out`, `pending`, `signed_in` or `renewing`). While a
sign-in is pending, `attempt` is the number its `POST /api/shaping/sign-in` reply carried, and
null otherwise, so a sign-in that replaces a pending one is a frame of its own and a window can
tell its own pending attempt from another window's. It never
holds a token, a code, the OAuth `state` parameter, a verifier or an authorization URL. The event
and the reconnect snapshot's `shapingSignIns` field are both behind `task-shaping` and
`shaper-sign-in`. While both are on, the list is sent on every change to it, such as a sign-in started, completed, renewed or
ended. While either is off the snapshot has no field. A flag change sends the list only when it
differs from the last list sent, and the daemon counts the empty list as already sent. Turning
either flag off sends one empty list, which clears every window, unless the last list sent was
already empty, when every window already holds an empty list and nothing is sent. Likewise a
daemon that starts with a flag off sends nothing, and turning both flags on while no connection
is listed sends nothing. Repeats are
suppressed by canonical JSON. `wireShapingSignInEvents` in
`src/server/shaping/sign-in/events.ts` is the one bridge, and `MissionState.shapingSignIns` the
only browser owner, empty before the snapshot and while a flag is off. It is not a
`LINE_INPUT_EVENTS` member. See
[Signing in over the API](task-shaping.md#signing-in-over-the-api).

## Plugins

`ui_plugins` carries `{ plugins, screens }`. `screens` is the plugin board and conversation window chosen in place
of the built-in ones, each a plugin id and screen id or null. `plugins` is every [plugin](plugins.md) as a
`UiPluginView`: its id, name, source, whether it is on, a `problem` when the approved copy cannot run, its
`waiting`, `current` and `previous` versions, up to 200 `changes` between the approved and waiting files, and when a
Git plugin was last checked. The event and the reconnect snapshot's `uiPlugins` and `uiPluginScreens` fields are
behind the opt-in `plugins` flag. The list is sent whole, at most 50 plugins, when one is added, approved, checked,
returned to its version before, turned on or off or removed, when an approved copy is found changed on disk, and
when another screen is chosen. Whether a plugin's own folder changed is not on the stream: an open window asks
`GET /api/plugins/:id/folder`. Repeats are suppressed by canonical JSON.

While the flag is off the snapshot has neither field and nothing reads the plugin tables. Turning it off sends one
empty list and no choice, which clears every window, unless that is what was sent last. `wireUiPluginEvents` in
`src/server/ui-plugins/events.ts` is the one bridge, and `MissionState.uiPlugins` and `uiPluginScreens` the only browser owners. It is
not a `LINE_INPUT_EVENTS` member: a plugin adds screens, never work.

What a plugin changes arrives on the events its handler already sends. A review, a pending turn and a steered turn
that came through one carry an optional `viaPlugin`, `{ id, name }`, and so does its turn in a transcript. Recent
activity is not on the stream: Settings reads `GET /api/plugins/:id/activity` every three seconds while it is open.

## Voice

While voice is enabled, `voiceIndicators` in the snapshot carries the saved indicator IDs.
After a preference write commits, `voice_indicators` carries the full selection to connected
windows. A window that missed the write receives the saved selection when it reconnects.

`voice_state` carries `{ state }`, the whole voice state (`VoiceState` in `src/shared/voice.ts`):
`mode`, `reasons`, `capabilities`, `configuredHotkey`, `registeredHotkey`, `hotkeyError`, `model` and `roster`. It is sent whenever the
state changes: a flag or the voice config changed, a listener's hello or a shell report arrived,
or one of them lapsed, which a daemon timer publishes with no request, or the speech model's
state moved. A model download publishes its progress at most every 250 ms, so a download is a
few frames a second for as long as it runs. The reconnect snapshot's
`voice` field is present only while the `voice` flag is on, computed at that moment. While the
flag is off no frame is sent, except one with the mode `off` when it is switched off: the desktop
shell reads no feature flag, so that frame is how it learns voice is off. Identical frames are
suppressed by a canonical form. `MissionState.voice` is the only browser owner, null before the
snapshot and while the flag was off at connect time. `wireVoiceStateEvents` in
`src/server/voice/state.ts` is the one bridge, wired once at daemon start. The state is a handful
of scalars, at most seven capabilities with bounded reasons, and the roster. It is not a
`LINE_INPUT_EVENTS` member.

`voice_card` carries `{ card }` whenever an utterance opens a card or changes its state.
Consumers replace the card by id. A model step that takes a second publishes a `resolving`
card. A faster decision publishes `pending` or `unsure` directly. A split is one card with two
targets in its `parts`. While delivery is in progress the card has state `pending`, reason
`delivering` and a null deadline. Its card actions are closed. A reconnect snapshot carries
both open cards and in-flight deliveries in `voiceCards`
while voice is enabled. The daemon drops them and the dashboard clears its map when voice turns
off. Recently heard stays in daemon memory and is read separately through the voice routes.

A [resend](voice.md#resending-a-lost-message) card is an ordinary `voice_card`. Its reason is
`resend` (counting down, delivering, then its receipt) or `resend-recipient` (a **Who is this for?**
card for a doubtful name, `resend` once picked), and its optional `resend` field,
`{ sourceId, heardAt, firstRecipient?, firstOutcome }`, says where its words came from. A resend
that sends nothing is a `cancelled` notice whose reason is its rule (`resend-nothing`,
`resend-stop`, `resend-in-flight`, `resend-duplicate`, `resend-delivered`, `resend-two-parts`,
`resend-expired`, `resend-no-recipient`) and whose `detail` is the sentence to show; a
`resend-expired` notice keeps the words in `parts`. A dashboard that ignores the field draws a
resend card as an ordinary `To <name>` card. There is no new event type, so `useEventStream` is
unchanged. `GET /api/voice/heard` returns three optional, memory-only `HeardEntry` fields:
`message` (the words an entry holds as a message, per part, with recipient and outcome),
`resentBy` (on a source: `{ id, recipient, state: "choosing" | "pending" | "delivered", at }`) and
`resendOf` (on a command: `{ id, heardAt, words }`). The heard log's columns do not carry them.

`voice_focus_session` carries `{ windowId, requestId, sessionId, resident, activate, dictation? }`:
a voice focus ([focus a session by voice](voice.md#focus-a-session-by-voice)) for the one dashboard
window `windowId`, which opens the session's conversation with the caret in its message box, then
claims and completes `requestId`. `activate` is “Bring Mission Control forward” when the request was
made. `dictation` (`{ capture, target, text }`) is a phrase heard in one of that window's fields:
the window removes its live preview when it moves, or types it back when it cannot. Sent only while
the `voice` flag is on. A reconnect snapshot carries none, and a reconnecting window never replays one.

`voice_roster` carries `{ roster }`, who can be addressed (`SpokenName[]` in
`src/shared/voice-names.ts`), whenever it changes: a resident profile or run, a task's call sign,
or a session starting or stopping a task with a call sign. It replaces `VoiceState.roster` and
nothing else, and a roster change sends no `voice_state` frame: the canonical form that suppresses
repeated states leaves the roster out, so the shell, which follows the mode, is not woken by an
agent starting. Each `voice_state` frame still carries the roster as it stands. Sent only while the
`voice` flag is on, and only when the roster changed. `wireVoiceNameEvents` in
`src/server/voice/names.ts` is the one bridge. It is bounded by the live resident profiles (at most
200) and the launched tasks with a call sign that are running, hibernated, or recently stopped and
still kept by the roster's retention rules ([who can be addressed](voice.md#who-can-be-addressed)):
a hibernated task stays however long it sleeps, and a stopped one leaves when its retention ends
or sooner when another agent takes its name. It
is not a `LINE_INPUT_EVENTS` member: the Line reads the task and session frames it is computed
from. See [Voice addressing](voice.md#spoken-names).

## Agent reports

`report_upsert` carries `{ report }`, one whole `ReportItem` (`src/shared/reports.ts`), whenever a
report is posted, first opened, marked read, or replaced; when its notification wording is
stamped (`announcedAs`, which is what raises its notification); and when an Away return digest
marks it counted (`countedInDigestAt`, so no window notifies about it afterwards). There is no
remove frame: a report is never deleted and outlives the session that posted it, so a read or
replaced report is upserted with its new state, and the dashboard drops it from its state on that
frame (`withReportUpserted` in `src/web/lib/report-state.ts`). An open window therefore holds only
the reports waiting to be read, however many it has seen. Replacing a report sends two frames, the
replaced report with its `supersededBy` set and then its successor.

The reconnect snapshot's `reports` field holds every report waiting to be read: unread, and the
latest of its chain. It is bounded by what the operator has not read yet. A session's whole
history, older versions and read reports included, is read on demand from
`GET /api/sessions/:id/reports` rather than carried here.

`report_mutes` carries `{ mutes }`, the whole list of muted report authors (`ReportMute` in
`src/shared/reports.ts`), after every mute and unmute. It is sent whole because the list is small
and applying it twice ends in the same state. The snapshot's `reportMutes` field holds the same
list. A muted author's reports still arrive in `reports` and `report_upsert`: the dashboard's
inbox fold leaves them out, so an unmute lists them again without a fetch.
`MissionState.reportMutes` is their only browser owner.

`MissionState.reports` is the only browser owner. It is not a `LINE_INPUT_EVENTS` member: no Line
stage folds reports.

## Work streams

While the `work-streams` flag is enabled (default-on), the reconnect snapshot carries `workStreams`
(`WorkStreamSnapshot` in `src/shared/work-stream.ts`), bounded by the shared limits in that
module (`WORK_STREAM_SNAPSHOT_MAX_BYTES`, `WORK_STREAM_SNAPSHOT_OPEN_LIMIT` open summaries
ordered by `id ASC`, `WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT` archived summaries ordered by
`archivedAt DESC, id DESC`, and cursors up to `WORK_STREAM_CURSOR_MAX_LENGTH`). The snapshot
also carries separate `defaultCounts`, exact `totals`, status-specific base64url cursors, and
`offPageNeedsYou` for open streams beyond page 1. Summaries carry only bounded scalars and
numeric counts; touched repositories, dialog projections, and archived task history are read on
demand via `GET /api/work-streams`, `GET /api/work-streams/:id`, and
`GET /api/work-streams/:id/tasks`.

Live updates arrive through `work_stream_remove` (evictions, deletions, or `reason: "flag_disabled"`
to clear every open window immediately when the flag turns off) followed by `work_stream_upsert`
(window updates, Default/envelope updates, off-page invalidations, and a one-time `autoReopen`
reason on live automatic reopen transitions that is never replayed on snapshot). Both events are
deliberately absent from `LINE_INPUT_EVENTS`, because the Line reads no work stream state.
