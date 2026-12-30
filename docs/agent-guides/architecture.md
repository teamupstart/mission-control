# Architecture and lifecycle

This guide expands the architecture rules referenced by the root `AGENTS.md`. Read the relevant section before changing ownership or lifecycle behavior.

## Process boundaries

| Surface | Entry point | Ownership |
|---|---|---|
| Daemon | `src/server/index.ts` | State-home owner, loopback HTTP server, and the only SQLite writer |
| Web dashboard | `src/web/bootstrap.ts` → `src/web/main.tsx` | Startup diagnostics, then React UI over HTTP plus one Server-Sent Events connection |
| Shared contracts | `src/shared/` | Wire types, schemas, and browser-safe shared logic |
| Electron shell | `src/main/index.ts`, `src/preload/index.ts` | Starts and embeds the daemon; supervises the packaged Foreman worker |
| MCP server | `src/mcp/server.ts` | Stdio child that reaches the daemon over HTTP |
| Foreman | `src/server/foreman/worker.ts` | Separate auto-responder process, HTTP only, never SQLite |
| Session intent | `src/server/goal/` | Daemon-owned objective and focus reconciliation; only the daemon persists it |
| Workflow engine router | `src/server/workflow-engines/` | Single workflow query and lifecycle router (`WorkflowEngineRouter`) over `WorkflowEnginePort` implementations (`V1WorkflowEngineAdapter` and V2's `WorkflowsV2`) |
| GitHub Inspector | `src/server/inspector/worker.ts` | Daemon-owned PR review state |
| Resident loop | `src/server/residents/loop.ts` | Sole coordinator of resident loop turns, timers and driver calls |
| Resident loop store | `src/server/residents/loop-store.ts` | Durable loop transitions, wake claims and pacing transactions |
| SDK supervisor | `src/server/sdk/supervisor.ts` | Daemon-owned embedded sessions |
| Terminal registry | `src/server/terminal/registry.ts` | Multiplexer and emulator mechanisms |
| Executable environment | `src/server/executables/`, `src/server/platform/executable-environment.ts` | Daemon-owned executable specifications, absolute resolution, provenance, refresh, and child PATH. The ladder's platform locations and the login-shell PATH read come from a per-platform table; every platform resolves to its POSIX row |
| Process inspection | `src/server/process-inspection/` | The `ps` and `lsof` reads of process discovery, cwd resolution, Codex rollouts, check start identity and the Pi generation lease, behind one per-platform inspector; every platform resolves to the POSIX one, which issues the same commands those sites did. The terminal resume guard and standalone scripts (`scripts/update-lock.mjs`, `scripts/recover-database.mjs`) still call `ps` directly |
| Process lifetime | `src/server/platform/process-lifetime.ts` | Starting a child as the root of its own process tree (`treeRootOptions`) and signalling or killing that tree (`signalTree`, `killTree`); callers keep their own `spawn` call. A leaf (Node builtins only), because the Electron main process imports it too |
| Native addon sources | `scripts/native-addon-sources.mjs` | Each listed addon's sources per platform; its `binding.gyp` reads `<@(addon_sources)`. A platform without sources gets none: the required state lock refuses it, the optional Keep Awake skips it |
| Hook bridges | `hooks/` | Small Node processes that post hook events to the daemon |

The live browser channel is SSE only. Do not add browser polling.

Before opening SQLite or running migrations, the daemon takes an OS lock on
`$MISSION_HOME/daemon.lock`. The lock is scoped to the resolved state directory, not the API
port. A second daemon pointed at the same home exits with the current owner's PID and port,
while daemons using independent homes may run concurrently. The kernel releases ownership on
process exit, including crashes; orderly shutdown closes SQLite before releasing it. The lock
file and its metadata remain at the same path across restarts and upgrades and are not a state
or database migration.

The daemon's commits do not wait on the disk. `src/server/wal-checkpointer.ts` runs the writer at
`synchronous=NORMAL`, so a commit only appends to the write-ahead log. A worker thread
(`wal-checkpoint-worker.mjs`) makes PASSIVE checkpoint passes on its own connection and does the
syncing. The writer's inline auto-checkpoint stays on only to bound the log's size. It is set to 64,000
pages instead of 1,000, so an ordinary write burst ends long before it. It copies committed pages and writes
no rows, so the daemon is still the only SQLite writer. A crash or kill of the process loses no
commit. An OS crash or power loss can roll back commits since the last pass, which follows new
writes within a second. If the worker cannot start or dies, the writer returns to SQLite's
defaults and logs `[sqlite] checkpoint worker failed`. Orderly shutdown closes the worker's
connection before the writer's.

Electron requests shutdown over each owned utility's private message port and holds the shell
open while Foreman and the daemon drain, bounded by the shared quit deadline. A utility timeout
or failed message requests termination and awaits its exit; the overall deadline lets Electron
reap any remaining utilities before the update helper handles verified survivors.
The daemon stops workflow checks before slower
session drains. The workflow engine's abort signal also follows a check through lease
acquisition to its spawn gate, preventing late branch execution during shutdown. Detached
check shims tear down their own group on loss of the private owner pipe. Orderly shutdown also
closes that pipe, so an unreadable identity or refused group signal
does not leave the engine waiting for the command's full timeout. The daemon remains
the only writer of interruption outcomes and lease recovery.

The detached update helper outlives the desktop and drains verified owned processes before
replacing the app. It never writes workflow state or releases leases; the daemon's existing
recovery owns those transitions after relaunch. The [desktop update ownership contract](../desktop-and-packaging.md#updates-from-the-installed-app)
defines capture, identity verification, cleanup and diagnostics for both helper modes.

## Resident loop ownership

`ResidentManager` owns profiles, launch reservations and task-driven run ends. `ResidentLoop`
reads pinned run revisions and observes Registry work-cycle completions and delivered human
turns. Its durable state and claim transactions live in `residents/loop-store.ts`; timers are
only a projection of `next_wake_at`. No browser, MCP process or Foreman worker sends loop turns.

The loop uses the supervisor's serialized idle-send boundary, rechecking human priority before
crossing it. Maintenance compaction uses that same boundary and completes only from native
harness signals with measured context. A claim precedes each wake; a lost acknowledgement pauses
conservatively. Recovery confirms a claim only from the complete pinned wake text after its
recorded transcript offset. Startup restores native sessions before reconciling claims and prunes only after
reconciliation. Shutdown disarms the loop before stopping SDK drivers. Unknown context pauses
before a wake claim. Restart retries recognize the durable restart pause and task outcome, so
completion of the old task cannot strand a replacement that has not yet reserved its request.

Resident transcript attribution requires a sent iteration in the same native conversation.
The store binds its first matching turn after the recorded transcript offset to a native message
id and timestamp; later human copies of the wake marker keep human authorship. Legacy claims
without conversation evidence are not attributed from their marker syntax.

The SDK driver reports the resident native token limit it actually configured. The supervisor
persists it with the SDK session and passes it back on resume. Codex therefore keeps its measured
backstop across catalog refreshes, rather than recomputing from missing metadata or silently
dropping the layer. Fresh launches and legacy rows without a saved limit still require the catalog.

`schedule_next_iteration` uses the existing signed session/episode credential, without granting
session control. The MCP child calls HTTP with a bounded timeout. The daemon atomically stores
its lifetime receipt and pending or waiting schedule; replay of a `callId` cannot move a wake.

`get_resident_instructions` and `propose_resident_instruction_changes` attribute the caller the
same way. A proposal is validated against the current profile and Persona text, stored in
`resident_instruction_proposals` keyed by the `request_input` review the daemon opens for it
(`requestInputReview` in `src/shared/request-input.ts`, the tool's own builder),
and applied by `ResidentInstructionChanges.resolution` (`src/server/residents/instruction-changes.ts`)
inside the transaction `/api/reviews/:id/resolve` writes the human's answer in. Revisions are
announced only after that commit. A resident's retro is a packet `runRetro` types into the
resident's own session (`src/server/residents/retro-packet.ts`), with no skill gate.

## Executable environment and subprocesses

Every process that can own or launch daemon work initializes `ExecutableLocator`: the direct
daemon, Electron main before it adopts or spawns a daemon, and the separate Foreman worker. The
locator captures inherited PATH once, performs one bounded login-shell read, and installs one
ordered child PATH before state ownership, discovery, or background work begins. A compatible
daemon adopted by Electron has already performed the same initialization in its own process.

`EXECUTABLE_SPECS` is the only registry for configurable built-in commands. Each specification
declares the command, prefixed override suffix, retained legacy overrides, supported absolute
candidates, and environment keys its child must not inherit. `ExecutableLocator` resolves a
specification to one absolute path plus provenance and a child environment. Detection, Setup,
model discovery, terminal actuation, pipeline integration, updater work, and launch consume that
same answer. A caller must not run `which`, hand-walk PATH, or carry its own application candidate
list.

Resolution is bounded and deterministic: per-tool override, supported absolute candidate,
operator search directory, supported version-manager directory, inherited PATH, login-shell PATH,
then OS default directory. There is no recursive or unbounded scan. Successful and failed answers
are generation-scoped. Misses may trigger one cooldown-bounded refresh; **Settings > Setup** forces
a refresh and reports the selected path and source.

There are three explicit exceptions:

- [GitHub CLI resolution](../harnesses-and-terminals.md#github-cli-resolution) uses a
  tool-specific search order.
- Operator-authored Workflow commands are dynamic by design. They run as direct argv inside the
  shared child environment, under the Workflow process supervisor. Their resolved record carries
  `id: null` so it cannot impersonate a built-in catalog entry.
- Truly fixed OS utilities are absolute paths declared in `FIXED_OS_EXECUTABLES`. The class is
  currently `/usr/bin/env`, `/bin/sh`, `/bin/bash`, `/usr/bin/osascript`, `/usr/bin/open` and
  `/bin/cp`. Do not add a bare command to this class.

## Session ownership

The Registry owns the session map. Terminal discovery and `SdkSupervisor` are its only producers.

Startup order matters:

1. Initialize the daemon-owned executable environment.
2. Acquire the resolved state-home lock, then open and migrate the database.
3. Read resumable SDK rows once and publish a bounded, inert restoring-session projection.
4. Bind HTTP and serve the built dashboard. Health means the authenticated daemon is reachable,
   not that every persisted SDK driver is ready.
5. Restore the prepared SDK rows serially in the background.
6. Register or evict every restored session through the existing Registry lifecycle, replacing
   each projection by the same stable id.
7. Start `ResidentLoop` claim reconciliation, then terminal discovery, only after the owned SDK
   restore promise settles. `ResidentManager.start()` has already settled pending launches.
8. Reconcile task, workflow, and review bindings after the first completed observation.

Restoring-session rows are not `Session` objects. They have no driver and participate in no Line,
Sitrep, notification, selection, action, workflow, Foreman, or automation path. The supervisor owns
their transient lifetime, while `Registry.sessions` remains the sole real-session collection.

After each discovery sweep attempt, the poller asynchronously reads the current branch once per distinct live SDK checkout path. A checkout has a ten-second read budget. On timeout the poller logs the path, keeps the session's last branch and continues. Later sweeps skip that path until its original read settles.

Discovery's unseen-session loop applies only to `runtime === "terminal"`. A missing terminal process says nothing about an SDK session.

Managed Pi may yield its SDK handle while startup awaits project trust or an extension's
`session_start` question. The supervisor still owns adoption, event pumping, and eviction.
Pi's adapter keeps only bounded in-memory question resolvers; shared request ids correlate
browser and Foreman answers. Replacement retires the old UI context and binds the new one
before its extensions start. Pi's public trust store owns allow/deny, and its resource loader
awaits that decision before enabling checkout-local executable resources. No Mission trust
table or separate Pi question lifecycle exists.

## A session going away

Both terminal and SDK sessions leave through `Registry.beginEviction`:

1. Emit `exited`.
2. Wait through the linger window.
3. Emit durable `session_remove`.
4. Let task, workflow, review, draft, and other subscribers reconcile.

Do not add another teardown route. Do not use `state === "exited"` for durable cleanup because a temporarily missed process can be rediscovered before removal.

Each durable `session_remove` subscriber needs a startup twin that reconciles after sessions have been observed. SDK restore completes before that first observation.

A concluded recurring mission records its owed session closure alongside task completion.
Forced retirement is durable and still uses `beginEviction`; terminal discovery cannot cancel
it or republish the retired process. The Registry retains only a cleanup target for a surviving
runtime, outside active sessions, until discovery or the SDK supervisor confirms shutdown.
The closure and its visible failure remain owed meanwhile. SDK restore evicts concluded runs
without launching their drivers or sending continuation prompts.

An SDK shutdown suspends its session. `taskLiveness` reads persisted rows during startup, before in-memory handles exist. `turn_in_progress` records interrupted work and is cleared only when the turn finishes or a successful context reset establishes an idle replacement.

## Tasks and worktrees

`Task.sessionId` points to the session currently executing the task. It is not task history. Work-episode bindings preserve provenance.

Only one non-terminal task may be bound to a session. Enforce this anywhere the pointer is assigned.

When an agent disappears, settle the task and retain its worktrees. Final completion commits
the done status and any session closure together. The closure sweep still stops the session.
Retention adopts pending `task_worktree_returns` obligations atomically on the first successful
owner-free observation. An accepted Kill enters retention through normal session eviction.

`TaskManager.stop()` detaches its registry subscriptions and stops retry scheduling, then drains
in-flight scout completions, the closure sweep, and the shared cleanup queue before the allocator
or database can close. An unreferenced retry timer does not make its subprocesses unreferenced.
Tests constructing per-case managers use `test/helpers/task-manager-fixture.ts`: it stops and
drains every manager after each test and supplies unknown occupancy unless the test injects
explicit evidence. This keeps invented checkout paths off the host process table while exercising
the same fail-closed return policy. Lifecycle and occupancy tests supply known, occupied, and
unknown evidence through the existing dependency seam.

A handoff from SDK to terminal is owned by `SessionTransferCoordinator`, backed by
`session_runtime_transfers`. It prepares Mission tools, reserves task and all active pinned
workflow ownership, holds writes, clears the task binding and drains the SDK before launching.
Only exact same-conversation and launch-resource proof permits atomic adoption through the
Registry, workflow and review owners. A cwd waiter is only a response budget. Store-backed
guards precede TaskManager startup and SDK restore; restart never repeats an uncertain launch.
See [session lifecycle](../session-lifecycle.md#continuing-the-same-conversation-in-terminal).

Worktree snapshots use a temporary Git index. Never capture through the real index. Reset helpers use `clean -fd`, never `-fdx`, so ignored warm dependencies survive.

The daemon constructs one `WorktreeManager` and injects it into task dispatch, Workflow checks,
manual lease routes, and maintenance. New task and check acquisitions use native slots by default.
Only a disabled policy or a positive native refusal may degrade to a disposable Git worktree; an
unknown native outcome fails closed. Cleanup follows the provider and exact lease identity stored
on the owning row, never current configuration. Native release remains conditional and
occupancy-gated, and clearing a task's worktree facts is atomic with recording the successful
release. Historical rows that name Treehouse retain their provider-specific cleanup path.

The retention ledger records verified owner absence, the aggregate Git-visible activity
of the primary and attached worktrees, and the deadline for the exact resource generation.
A return to tracked use revokes both the clock and an outstanding claim synchronously.
The daemon uses the unfiltered Registry inventory, including lingering exits and hidden cwd
discoveries, along with durable task, SDK, transfer and check lease records. Path reservations
exclude daemon launches and cleanup on overlapping physical checkout paths. Discovery must
have completed before absence can start a clock.

The observer issues claims through `TaskManager`'s shared repository cleanup queue. The
manager revalidates ownership, the claim, occupancy, Git registration, changed files and
publication before calling the provider, and at the destructive boundary under the native
slot lock where applicable. Git fallback moves ignored files to evidence under the cleanup
reservation when the sweep is enabled, then requires a strict clean status. It removes without
force and keeps local branches.
Archives must settle before teardown. Explicit cleanup and check-lease release retain their
existing ownership paths. See the [retention policy](../worktrees-and-checks.md#task-worktree-retention)
and [configuration reference](../configuration.md#task-worktree-retention).

A terminal task that holds only native pool leases may be claimed before its deadline (`RetentionClaimInput.early`, after a verified departure and a
read-only proof that every slot is clean and published), and past its deadline
`reclaimForRetention` archives each slot's uncommitted and untracked files before the provider
resets it. Both go through the one reclaim core, so the retention module still imports no
teardown path. A refused early attempt releases its claim without backoff and leaves the
deadline alone. `TaskWorktreeRetentionObserver.nudge` runs a targeted pass when a task ends or
a session leaves and never overlaps a full pass. See
[Pool slots of finished tasks](../worktrees-and-checks.md#pool-slots-of-finished-tasks).

Manual development sessions acquire and return native leases through the daemon's loopback API.
The client does not create an independent inventory, and shell exit does not imply return.

A repo-less resident is the exception to task repository ownership. Its task carries a nullable
workspace marker, and `taskHasRepository` excludes it from Git, worktree, retention and repository
grouping paths. `ResidentManager` owns its per-run directory through the existing run-end events
and startup reconciliation; removal waits for SDK shutdown and durable session removal.
Profile state is separate: `residents/state.ts` owns
`residents/profiles/<profile-id>/state`, never removed by run cleanup. The resident launch
contributor describes it, and the SDK supervisor derives it from the run's profile identity
on launch and restore. Drivers expose it and grant directory access; Claude also sets its
flag-layer auto-memory directory. `ResidentManager.resetState` excludes launch reservations
while clearing state and refuses all open runs or surviving runtimes, including ended runs.
Archival retains state, matching the profile's durable history.


## Dispatch runtime

Runtime selection has one owner: `resolveDispatchRuntime`, composed with `resolveSessionRuntime`.

After provisioning, dispatch branches once:

- Terminal: home, discovery wait, readiness wait, and intent delivery.
- SDK: no terminal home, no discovery wait, no terminal readiness wait, and the initial prompt is turn one.

The terminal discovery wait binds only the worker the launch's own spawn started, never the
first agent in the checkout. A cancelled launch and its replacement can share a worktree while
the old worker waits to be retired, so `Registry.waitForLaunchedSessionAtCwd` accepts a session
only through the identity the spawn returned: its terminal resource, or the launch wrapper
(`launchProcess`, else the one recorded in `launchStateHome`) the agent descends from. The real
spawner returns `launchStateHome` on every backend, because the wrapper always runs from it. A
spawn that returns no identity at all fails the dispatch before discovery and leaves its
terminal standing: when a worker appeared is not evidence of whose it is, since a cancelled
launch's agent can be discovered late. Prompt acceptance is read from the delivered session
alone, for the same reason.

A missing or unusable stored runtime falls back to the harness's first supported runtime.
An unknown or unsupported stored choice is reported. A resolved SDK runtime requires a supervisor.

A dispatch that declares required Mission MCP tools fails on both arms unless the launch carries the registration **and** the built bundle publishes those tools, established by one real `initialize` + `tools/list` handshake cached per build. Fail before the agent spawns: a scout that cannot call `submit_scout_artifacts`, or a member that cannot call `submit_ensemble_result`, cannot finish its task normally, and the existence check alone cannot see a stale `dist/`. A human may explicitly confirm closing a scout without its report after seeing the archive warning; automatic completion remains gated. An MCP-client dispatch declaring no tools never spawns that probe and is unaffected.

Installed-extension harnesses carry those tools through their extension instead of an MCP
descriptor. Pi's pre-provisioning health check probes the actual bridge with `tools/list` and
requires the entire `MISSION_MCP_TOOLS` registry, including every plan and scout requirement.
An extension that loads but lacks even one registered tool cannot pass dispatch availability.

Managed Pi SDK dispatch requires a healthy extension even for kinds such as `ship` and
`bugfix` that declare no MCP requirement. Pipeline tasks use a separate provider-owned
host path instead of the managed Pi SDK dispatcher. Task-backed SDK launch,
restart restore, and `/new` preserve that policy; an unhealthy replacement preserves the
current conversation. Direct SDK sessions without a task keep the optional-extension behavior.

Scout report publication is also available on request from other registered sessions. Registry
observations project signed session capabilities; the archive gateway checks live ownership,
and directory-scoped capture jobs publish independent immutable bundles. Taskless jobs have
no task id. Source-session provenance lives in the manifest and its disposable index projection,
so the session’s Scouts tab reuses the archive API and `archive_changed` rather than growing
the session snapshot. Only scout task completion requires report readiness; every owned checkout
cleanup settles its explicit capture jobs. See [Archives](../archives.md).

## Managed plans

`src/server/plans/store.ts` owns repository identity, pinned artifact policy, the operational
ledger, immutable manifests and recoverable checkout writes. MCP is an attributed HTTP
bridge and never writes SQLite. `save_plan` exposes a ready revision only after all retained
and policy-eligible checkout bytes verify; readiness is not approval or publication.
The existing archive manager consumes exact registered revisions alongside legacy diff
capture. Preview reads use scoped plan/revision/file identifiers and the shared HTML sandbox,
without widening session-file access. See [managed plans](../managed-plans.md) for the
flow and tool contracts. `plans/inputs.ts` verifies pinned inputs at dispatch and assignment;
`plans/publication.ts` owns exact human approval, frozen validation and durable local receipts.
WorkflowManager owns its notification/recovery lifetime. Receipts update only plan artifact edges;
TaskManager retains completion and eviction ownership. Foreman and MCP never write SQLite.

## Delegated session control

The Registry owns the transient per-controller grant and its session projection.
The desktop preload arms a single-use authorization from a trusted menu selection. Main
consumes it over the private utility-process channel; HTTP supplies only the request id,
session id and setting, never the authorization. The daemon rechecks the same Registry
identity used by the grant after the asynchronous check before enabling control. Standalone
daemons fail closed.
Main registers every dashboard click arm, this one, the resident Launch and the Feedback
report's, through `serveDashboardClick` in `src/main/dashboard-click-ipc.ts`, which owns the
reply rule. The desktop e2e fixtures use the same registrar.
A resident's desktop Launch click is the only other way a grant is created, and it reuses every
part of the above. `launchResident()` arms `mission:resident-launch-click` for the launch's
request id, profile id and revision through the same preload capability. Main keeps both arms in
`src/main/session-control-authorization.ts` and answers both asks over the same utility-process
port. `ResidentManager.launch` consumes the click after reserving the run and before creating its
task, and only for a caller `sessionControlCallerRefusal` accepts and a pinned revision with
`authority.controlOtherSessions` on. It records `control_authorized_at`, then calls
`Registry.setSessionControlEnabled` once the run's session has a `sessionControlIdentity` bound
to the run's task, and records the conversation, cwd and work episode it applied to before it
logs the grant. A grant it cannot apply or record is taken back and the record cleared. After SDK
restore, before resuming interrupted moves or on the first completed sweep, it re-applies the grant only when those three and the task
match exactly, and otherwise clears the record. A revoke through the toggle route clears it
through `ResidentManager.sessionControlRevoked` before the live grant is turned off.
A same-revision model fallback or return can transfer a live grant once. The handoff record
joins the old task's completion and durable session closure. A session-only grant stays
ephemeral. See [security](../security.md#delegated-session-control).
**Restart on new profile** arms the same resident-launch capability synchronously from its
desktop click, using `residentRestartRequestId` and the displayed new revision. Its route passes
the same caller check to `ResidentManager.launch`. The replacement receives its own grant only
when its pinned revision requests control and the click matches; it never copies the old grant.
`session-control.ts` authenticates the current signed session credential and checks that
grant before translating typed commands to the existing dashboard routes. It introduces no
second driver, terminal write policy, queue owner or review lifecycle. New session-control
actions belong in the shared discriminated schema and the exhaustive route translator;
there is no arbitrary-path proxy. Grant changes and actions use the existing session event
ledger. Delegated reviews are conversation history, while human approval queries keep their
human-only meaning.
The verified controller is associated with the exact internal `Request` through a private
WeakMap in `session-control.ts`, removed when dispatch finishes. Answer handlers read that
association separately from their public human/Foreman schemas, so concurrent direct requests
cannot inherit delegated attribution. Delegated single-option commands and SDK form answers
require the current prompt id. Pane form rows retain their existing request-id compatibility. Authenticated revocation
still removes the grant if the live session identity changes while authorization is pending.
A delegated `/inject` also reserves a `session_delegated_turns` row through
`delegated-turns.ts`, keyed by the target's note key, before delivery and releases it only on
positive evidence nothing landed. `attributeTranscript` binds each row write-once to the native
turn it produced, so the sender survives a restart and identical text from two controllers
keeps two senders when the second is reserved after the first is bound (concurrent rivals are
contested, below). Each row records the target transcript's byte size at send, and an unbound
row binds, in rowid (reservation) order, to the first unclaimed user turn with its words
written after that offset in the file, walked with the reader's forward `after` page. Binding
never depends on the page being read, so an operator turn written before the delivery, or a
later repeat on a page that skips the delivery's own turn, is never claimed. Bound turns answer
by exact native id; the timestamp fallback for re-synthesized ids (Codex) applies only when the
whole transcript, not just the page, holds exactly one user turn with those words at that
timestamp, so a same-millisecond operator repeat is left unattributed rather than credited.
Every other sender of words to the target - the `/send` and `/inject` direct arms and the
pending-turn delivery seams - calls `noteOtherSend` before it writes, which persists the send in
`session_other_sends` so it still races a delegated send after a daemon restart; `/send` does so for an
unsubmitted draft too, since the operator's Enter submits it outside Mission Control. While a
delivery of some words is contested or boundary-less, `delegatedTurnSources` reports matching
unbound turns written inside such a delivery's window (judged on the turn's own timestamp, so
the doubt does not lapse) as `ambiguous`, and `attributeTranscript` drops every live label on them,
Foreman's included, and marks them `originUnresolved` so a reader of the operator's own words
(the retro correction scanner) skips them. Rivalry and `reconsider` compare the stored sender as
id plus name, so one controller renamed between two in-flight identical sends counts as two. A delegated row whose
words race such a send, in either order, is marked `contested`, persisted, and never bound. An
in-flight check never credits a landed turn to another send while a contested or boundary-less
delivery of the same words is unbound. A send with positive evidence that nothing landed
(`pasted: false`) is withdrawn with `withdrawOtherSend`, which clears the contest once no
other send of those words remains. A transcript that is not located yet, or whose size cannot be read, stores a NULL offset,
and that row is never bound. A reservation whose words match a different controller's unbound,
unexpired delivery contests both, after first binding what has already landed; the same
controller twice cannot swap names and stays bindable. Withdrawing a send and releasing a
delivery both call `reconsider`, which clears a contest only when no other send is remembered
and the remaining unbound deliveries of those words belong to one controller. The text-keyed `injections.ts` label still covers the other origins and Goal suppression.

The binding rule above lives in `delivery-binding.ts` (`DeliveryLedger`), and a second table
uses it unchanged. Both ledgers are constructed and registered together in `delivery-ledgers.ts`,
which each table's owner imports, so the shared claim space never depends on import order. The ledgers share one claim space: a turn is bound by at most one row of
either table, and an unbound row of the same words in the other table is a rival that contests
both, exactly as two controllers do. Outbox rows the daemon writes about a review
(`review-continuation:` ids) start with a marker line owned by
`src/shared/review-message-envelope.ts`: a message-mode answer, a call-mode late answer and a
snooze instruction alike (`queueReviewPendingTurn`), whenever the review id is review-shaped.
`formatReviewEnvelope` writes no marker for an id that is not review-shaped, such as a synthetic
or hand-built id, so that row is plain text, and it folds onto the conversation's queued answer row by plain
concatenation, leaving the folded row unmarked. A marked answer never folds into an unmarked row.
At delivery, `pending-turns.ts` reserves a `session_review_deliveries` row through
`review-deliveries.ts` for such a row instead of noting another send, and only for a row with
that id prefix, so an operator message that starts with the marker is noted like any other send.
`attributeTranscript` gives a bound turn `origin: "harness"` and a `review-message` presentation
(`envelope`, `reviewIds`) from the row alone; the dashboard draws it as answer cards in
`mergeConversation`, and a review it cannot find as a `delivered` row ("no longer available",
or "Couldn't load the question" once the history read was refused or its retries ran out), never as the raw turn. The resolved-reviews route adds every review the
conversation's deliveries name, bound yet or not (`deliveredReviewIds`), to its capped history, so an old delivered answer keeps its
card however many newer reviews there are. A delivery's words on a turn no delivery claims drop the live label, as a
delegated copy does. Bound review rows are never pruned, nor are contested or offset-less ones
(they keep a turn's "could be Mission Control" doubt); an ordinary unbound row past the
delivery window is pruned on the goal tick only once a binding walk has expired it (the tick
walks live conversations itself, so a turn nobody read for a day is bound, not dropped), or once
no live session holds its conversation and the delivery itself is older than the goal table's prune
age (the cutoff compares `delivered_at`, not when a session last held the conversation, so an old
unbound row can go on the first tick after its session exits). A steered delivery's plain echo record (the same words
right after its mid-turn record, before any agent turn) is found by walking the file from the
row's offset, so it is answered like its record whichever page holds it. That decision is
persisted on the row (`steer_echo`), and any other send of the same words - an operator or
Foreman send through `noteOtherSend`, or a recorded delivery of either ledger through
`DeliveryLedger.reserve` - settles it from what the file already holds before that send is
written (`onSend`), so an identical copy that lands right after a steered delivery is never
taken for its echo. That listener (`review-steer-echo.ts`) is installed in `delivery-ledgers.ts`
with the review ledger itself, so it runs before every send into the claim space even in a
process that never imported `review-deliveries.ts`. Only a read that reaches the end of the file settles "no echo"; a failed read
or a missing transcript decides nothing. Each row also persists the one prompt-hook echo it owes:
`captureHookGoalPrompt` spends it (together with any in-memory injection claim for the same
delivery) before an operator follow-up's echo ticket, and the debt clears on the delivery's
work-cycle completion or `HUMAN_ECHO_TTL_MS` after its turn became next, so N deliveries and M
operator sends of the same words yield M Goal revisions whenever each delivery's own hook echo
arrives before its debt clears. A delivery whose echo never arrives leaves its debt standing until
then, and an operator copy of the same words submitted in that time spends it and is not captured. The debt's turn is stamped when
the runtime is handed the text (`stampReviewDeliveryHandoff`, at the SDK acceptance guard or the
terminal write boundary), not at reservation, and no completion or TTL clears it before then.
That handoff is persisted (`handed_at`) before the write, and only a handed-over delivery's debt
can be spent, so a reservation a restart interrupted before the handoff never swallows an
operator prompt;
the TTL itself restarts at the handoff. Bound rows are kept for good, so a conversation's rows
grow with its history; the Goal reader and the expiry scan only a per-conversation list of the
deliveries that still owe an echo, rebuilt from the rows whenever the ledger's caches drop. An arrival that spent the
echo of a delivery not yet accepted is captured after all if the runtime then refuses it.

Workflow tools reuse the identity-only `sessionControlCaller` verifier through
`workflows/mcp.ts`. Current binding session and note-key ownership permits self-control;
other targets require the existing Registry grant. The daemon enforces ownership for list,
detail and all action target families before invoking dashboard handlers. List scope is a
store SQL predicate applied before pagination. Shared request contracts and the closed endpoint
translator live in `src/shared/workflow-mcp.ts`; the stdio child supplies the signed credential
and never falls back to an unscoped dashboard route. WorkflowManager remains the state owner.

```mermaid
flowchart LR
  Operator[Trusted desktop menu selection] --> Shell[Private preload and Electron shell]
  Shell -->|Single-use private reply| Auth[Daemon authorization and identity check]
  Auth --> Registry[Registry grant]
  Agent[Controller MCP tools] --> Gate[Live credential and grant check]
  Registry --> Gate
  Gate --> Routes[Existing dashboard action routes]
  Routes --> Runtime[SDK or terminal]
  Routes --> Reviews[Review and queue owners]
  Registry --> SSE[Session upsert to dashboard]
```

## Harnesses and terminals

Harness capabilities split by purity:

- `HARNESS_CAPABILITIES` in `src/shared/harness-capabilities.ts` is browser-safe.
- `HARNESSES` in `src/server/harness/index.ts` adds filesystem and process behavior.

Reach behavior through `capabilitiesFor`, `harnessFor`, or the focused accessors. Do not branch on `session.agent`.

Terminal vendors are hidden behind `MULTIPLEXERS`, `EMULATORS`, and `bindPane`. UI and actions branch on capabilities, not vendor IDs. Use:

- `canWriteTo` for a terminal pane operation.
- `canMessage` for any reachable conversation, including SDK.
- `paneToken` for pane-scoped maps.

### Work-cycle lifecycle

The Registry is the sole owner of normalized work-cycle state. Terminal hook adapters translate
their raw event vocabulary into `work_started` and `turn_completed`; SDK driver state reaches the
same Registry transition path. Generic Registry, Foreman, Workflow, and task code must not inspect
raw hook event names to identify a completed turn.

An SDK `turn_done` that carries a capacity `failure` is not a completion while the supervisor
holds a retry for it: the Registry keeps the card working with the retry countdown as its
activity and emits no `turn_completed`. When an accepted turn is already queued behind the
failure, no retry is scheduled because that turn is the retry, and the cycle likewise stays
open until it ends. Cancelling the retry timer does not by itself complete
the cycle. The cycle completes when:

- a later turn ends without a capacity failure. That turn can be the retry's own continuation,
  a delivered message that replaced the retry, or a turn the driver was already running when
  the retry came due;
- the attempts are spent, on the last failed turn;
- an operator interrupt cancels the waiting retry, or the driver refuses the retry's send;
- a context clear the driver confirms. The completion is recorded against the replaced
  conversation's logical key, never the replacement's.

Stopping the session cancels the timer and leaves the cycle active, because the work was not
finished. A clear, stop, or interrupt the driver refuses re-arms the retry at the same attempt
and emits no completion.

`session_work_cycles` stores one current projection per logical conversation key: generation,
active state, completion time, and update time. It is separate from `session_events`, whose any-row
query remains proof that terminal hooks were seen, and from `session_work_episodes`, which owns task,
branch, agent identity, and pull-request provenance. The active bit is durable so work observed
before a daemon restart can still be completed by a later turn-end signal.

`Session.workCycle` is an optional wire projection. Missing state means no lifecycle activity is
known for the current logical key and consumers must fail closed. A context clear or driver rebind
selects the new key's state instead of carrying a generation across conversations. Generations are
monotonic only within one logical key and advance only when a normalized completion follows
observed work. Idle notifications and duplicate turn ends do not advance them.

Prompted automatic completion stores the last consumed generation on the Foreman queue row. The
daemon compares the submitted logical key and generation with `session_work_cycles` in the same
write that consumes it; queue items retain drain precedence. Reconciled intent is checked
separately for staleness, while evidence fingerprints remain proof and workflow idempotency rather
than lifecycle identity. Historical `prompted_goal` values are read only for an idempotent upgrade
bootstrap: a value matching the current resolved intent marks the current completed generation as
consumed only when the cycle is inactive and its completion does not postdate the legacy activity
watermark. A row from before that immutable watermark existed instead records the current settled
generation as a conservative legacy cutover ceiling: that ambiguous generation cannot be claimed,
while a later completed generation naturally becomes eligible. A null or mismatched guard, active
cycle, or completion newer than a known watermark stays eligible. New decisions never use the
legacy intent/evidence columns as a fallback trigger.

### Task completion contract

`src/shared/task-completion.ts` owns the browser-safe completion policy, with an exhaustive
`Record<TaskKind, TaskCompletionContract | null>` describing what "complete" means for a task kind's
initial implementation handoff: what must be done, and what post-completion work is explicitly deferred
to a later owner. That handoff is a completion boundary that can span turns rather than a single-turn
rule - for example, a `bugfix` task ends its first turn when `request_input` returns an async receipt
and completes the handoff only after the operator chooses a path and the chosen path is implemented and
verified. `ship`, `bugfix`, and `document` share the publication deferrals, with kind-specific
completion requirements (`bugfix` requires a deep root-cause investigation and reproduction where
practical before framing options, presenting observed evidence, root cause or remaining uncertainty,
and practical options with tradeoffs - including a remove, simplify, or avoid path when warranted
alongside targeted fixes - asking via `request_input`, and waiting for the operator's answer before
implementing and verifying the chosen path; `document` requires repository documentation and
comparison checks). The delivered handoff appendix
(`src/server/task-contract.ts`) and Foreman's verify prompt render from that one record, so the
boundary an agent is told and the boundary it is judged against cannot drift apart.

Prompted completion supplies the contract to `verifyItem` as an optional trusted-policy input,
resolved from the durable task kind on the live session. It is rendered above the untrusted
evidence fence, alongside the objective and never in place of it. Queue-item verification and
personal sessions pass no contract, so their behavior is unchanged. Trusted policy is never
derived from transcript prose.

Plans additionally defer PR follow-through while a workflow owns publication. Delivery uses
the selected task workflow, while Foreman and `get_plan_publication_context` read the Workflow
manager's current binding projection. A Persona-free workflow is still an owner. Pending or
paused bindings and failed reads are unavailable, not unbound; explicit archival permits the
skill's direct path. Foreman rechecks identity, immutable version, and trigger mode around
verification. Plan commit/push remains required before scheduling path-only tasks; dependency
release still follows observed merge. No second workflow trigger or SQLite writer is added.

### Prompted completion disposition

`foreman_queues.prompted_decision` holds one validated JSON record - logical key, generation,
outcome, bounded summary, bounded blocking gaps, decision time - describing why the current
consumed generation stopped. Outcomes are append-only:
`held`, `workflow_claimed`, `asked`, `direct_handoff`, `retired`, `empty`, `verification_failed`,
`direct_handoff_undelivered`.

It is written by the same statement that consumes the generation, on both atomic boundaries: the
ordinary consume route and the Workflow completion claim transaction. A refused or rolled-back
claim writes neither.

There is exactly one amendment, and it narrows rather than writes. Direct shipping is
mark-before-inject: the handoff is durable before the instruction types, because a retried direct
injection is the double push, so a failed injection cannot be rolled back. Foreman instead corrects
the record over `POST /api/sessions/:id/queue/wrapup/prompted/undelivered`, which moves that
generation's `direct_handoff` to `direct_handoff_undelivered` and nothing else. It requires the row's
consumed generation and the stored decision's own generation to be the one named, so it cannot
create a decision, spend a generation, touch another generation's reason, or relabel an outcome that
is not a handoff. The generation stays consumed, the latch stays latched, and the Ship it? card
raised alongside is the recovery. A second call is refused, which is what makes the caller's
best-effort retry safe. It is current projection, replaced by the next generation, while
`foreman_episodes` remains the append-only history of what Foreman did.

Reads fail closed. Unparseable JSON, an outcome this build cannot interpret, a logical key that is
not the row's own, a generation that is not the row's consumed generation, or a reason the write
schema would have refused - most sharply, a non-`held` outcome carrying gaps - all read as no
actionable decision and emit one bounded diagnostic; the generation stays consumed either way, so
nothing replays a spent turn. The reader runs the write schema over the stored payload rather than
restating its rules, so length is clamped and contradiction is refused: an over-long summary is the
same decision described at greater length, while gaps an outcome may not carry are feedback no
verifier wrote, and normalizing them away would manufacture a decision that is well-formed,
actionable, and not what the row says. A legacy row with no decision is consumed with an unknown reason and
is not fresh work. A context-key rotation selects another row, and no disposition migrates across
logical keys.

### Pre-PR ship recovery projection

`foreman_queues.prompted_recovery` is a validated current projection for the bounded ship
shepherd. It stores task id, logical key, intent episode, current completed work-cycle generation,
the Phase 1 decision identity when one exists, append-only reason, attempt, deterministic marker,
claim time, next eligibility, delivery knowledge, and a bounded payload summary. The episode keys
the reason-specific attempt budget across later generations, while the generation stays in the
marker as the per-delivery idempotency identity. It is not history;
`foreman_episodes` remains the append-only audit.

The Foreman worker's fleet pass orders PR follow-through before ship recovery, then excludes every
touched pane from ordinary target processing. The worker reads policy inputs over HTTP and the
daemon alone writes recovery state. The claim route rebuilds eligibility from the current Registry,
task, queue, Workflow, PR, diff, config, trust, invite, and work-cycle projections before a database
compare-and-set. This makes the worker's earlier snapshot advisory rather than authority. Unknown
injection results stay claimed across worker and daemon restarts; only a positive non-delivery may
release the exact same attempt.

Recovery reasons are structural except `idle_ambiguous`. A newly consumed `held` decision for an
eligible managed ship task may claim and deliver its structural gaps in the same worker pass, using
the same daemon projection and delivery path as the shepherd without waiting for the first quiet
window. Human-driven sessions remain silent, and the shepherd remains the later backstop.
The prompted decision stores its intent episode and held-round count. A later generation in the
same episode feeds the prior gaps and strikes into verification, and the daemon increments the
held round at its single consume write point. Decisions and recovery projections without episode
metadata retain legacy generation-scoped behavior and never acquire cross-generation continuity.
`idle_ambiguous` invokes the existing Review model
through a fresh tool-less call and records spend under `foreman:ship-recovery`. The parsed output is
post-checked against the pre-PR authority boundary. No recovery model can add repository scope or
authorize commit, push, pull-request creation, merge, cleanup, another task, or a human answer.

### Immediate holds after publication

The daemon pins the task-owned PR observation on a held decision. Only the immediate route
can relay that hold. The worker and daemon use the same primary-first open PR projection
as review follow-through and recheck ownership through the final transport write guard.
A closed, merged or disappeared PR cannot turn the hold into a delayed pre-PR recovery.
The existing recovery marker additionally binds the PR URL and a fingerprint of sorted
tracked gap IDs and paths, falling back to the summary for a hold without structured gaps.
The claim transaction reserves one of three slots per canonical PR in `foreman_pr_hold_claims`.
A unique conversation and generation prevent replay and a unique PR and fingerprint prevent
duplicates across generations. These claims have no next eligibility, including after a
confirmed non-delivery. They never arm workflow auto-submit.

## GitHub Inspector and PR provenance

The workflow's Code Quality Judge and GitHub Inspector have different owners. Code Quality Judge
is a normal tool-less Persona introduced in the frozen No-Mistakes Review v9 graph. The current
v13 graph runs it alongside Code Risk Reviewer and Code Design Reviewer in stage 3, followed by
Test Evidence Auditor, Documentation Steward and Slop Filter in stage 4, all inside the local
repair loop before the Pull Request action. Version 13 also enforces criterion-mapped evidence
readiness before that graph can create its first attempt. Canonical publication-only criteria may
carry `fulfilledByAction: pull_request`; the evaluator defers their proof only while a forward
successful route in the pinned graph still reaches a `pull_request` completion contract.
Readiness and Persona review inputs preserve `deferredToAction` without marking the criterion
satisfied or changing its materiality. The annotation survives run-criteria reuse. Existing runs classify missing timing metadata once
without recompacting their stable rubric; the first successful result, including explicit nulls,
is persisted on the run. A recovery segment can classify a paused run using its existing evidence.
Past submission contexts and override records are never rewritten. Exhausting a round's evidence
refinements advances the final packet with its gaps intact so the judges can evaluate it.
GitHub Inspector is the optional daemon service below; its durable remote observation and review
provenance remain the input Shipping trusts.

Shipping keeps a durable same-round SessionAction continuation even when Pull Request routes
directly to End. `captureAndActivate` classifies that immutable downstream graph before applying
readiness: only-End reachability skips criterion-mapped readiness because there is no evaluator
consumer, while any reachable Persona or Check preserves the fresh-evidence gate. A final Pull
Request action uses the verified publication for that delivery, including with Inspector. The
receipt pins the original PR and commit, so subsequent pushes cannot replace the content the
workflow reviewed. Late discovery can establish that original tree from GitHub branch activity.
Inspector gates verify the live head and require resolution of Inspector findings. Under
`inspector_only`, an opening with a different tree can prove the reviewed work through
[Git ancestry](../workflows.md#repairs-pushed-after-review). The gate checks the current
head against fresh GitHub evidence independently of why it was pushed. Persona review
stays attached to the original tree.

The GitHub Inspector stays in the daemon so it is present in packaged Electron builds and its state survives restarts.

The GitHub Inspector comment marker `mission-inspector:v1` is append-only because it already exists on GitHub. Parse a future version alongside it rather than replacing it.

The GitHub Inspector owns recurring observation of adopted PRs. Its tick writes `observed_head_sha`,
`observed_state` and `head_ref_name` onto the adoption ledger beside `head_sha`, which records
the last completed review. The `pull_request` session action uses the observed columns to check
whether the branch reached the PR before downstream stages read fresh evidence. For a settled
Pull Request action that still needs proof, `WorkflowManager` periodically retries discovery in the
bound checkout's GitHub origin even when the branch poller has no candidate. A branch-poll hint or
manual recheck can also prompt a lookup. The manager writes verified adoptions to the same ledger.
A newer observation that contradicts an in-flight verification response keeps the original attempt
waiting and preserves the reviewed submission. A closure confirmed by current read-back blocks
the attempt. For candidate selection, blocking rules, and recheck eligibility, see the
[Pull Request workflow guide](../workflows.md#pull-request-actions).

The review allowance recovery flag (`inspector-review-recovery`, on by default) does a narrow, read-only GitHub ref check when an
operator requests a grant. The transaction records the receipt and releases any backoff
earned by the cap. The regular sweep still owns PR observations and completed reviews. Before
applying a recovered review, it confirms GitHub still reports the head and base it reviewed.


### CodeRabbit observation and delivery

The Inspector adoption ledger owns CodeRabbit state through the validated `code_rabbit_state`
column. The same daemon poll runs for Inspector or the independent Shipping switch, completing
thread observation before review work. Inspector review/posting and Shipping merge consent stay
separate. The nested `InspectorSummary.codeRabbit` projection carries equivalent primary and
attached-PR observations through Registry/SSE; it is not an Inspector finding or review receipt.

Foreman's existing PR pass requests a bound CodeRabbit injection. The existing `/inject` route
rebuilds ownership and consent, assembles the text, claims current root generations atomically,
and rechecks under the existing terminal/SDK write lock. No other process writes SQLite.

## Workflow engine routing

Every subsystem outside `src/server/workflows/` that asks about a workflow definition, binding,
conversation ownership, completion claim, evidence, reset, conversation move, pull request policy,
or merge gate goes through `WorkflowEngineRouter` (`src/server/workflow-engines/router.ts`).
Each workflow engine implements `WorkflowEnginePort` (`src/server/workflow-engines/port.ts`);
V1 is wired through `V1WorkflowEngineAdapter` (`src/server/workflow-engines/v1-adapter.ts`), and V2 is `WorkflowsV2`
(`src/server/workflows-v2/port.ts`, see [Workflows V2](../workflows-v2.md#for-developers)). Neither
engine imports the other. V2 reads shared workflow code through `src/server/workflows-v2/library.ts`
alone, which Oxlint enforces (`repository/workflow-engine-boundary`).

Routing follows one rule: a workflow id goes to the engine that owns that workflow; a binding or
run id goes to the engine that owns it; a conversation question goes to the engine that owns the
conversation, else to the engine of the workflow its task names, else to V1; lists join across
engines; and `mergeGate` holds a merge if any engine answers `"pending"` or `"spent"` (with
`"pending"` taking precedence).

One conversation may have at most one active workflow owner across all engines. V1's binding
creation, task dispatch arming, external handoff, and reattachment all check for another engine's
owner and refuse non-`v1` workflows.

The Registry stores workflow runs, workflow bindings, and workflow reset hooks per engine
(`initializeWorkflowRuns(engine, runs)`, `initializeWorkflowBindings(engine, bindings)`, and
`registerWorkflowReset(engine, cleanup, check)`), so initializing one engine never erases another
engine's rows while readers still observe one joined list and the first reset blocker wins.

Shared SQL readers outside `src/server/workflows/` (checkout cleanup holds, the direct shipping
guard, and workflow archive checks) query the shared views `workflow_owners` and
`workflow_open_runs` instead of V1's runtime tables.

## Workflow repository reviews

`workflowRequiresRepositoryCapture` examines the pinned graph. A read-enabled Persona selects
the artifact sealing path in `WorkflowManager`. The manager checks reserved evidence and external
artifact expectations before promoting the candidate. It activates the ready claim before the
engine schedules a reviewer. The supervisor binds the resolved execution and model call to the
active submission claim. The isolated SDK process reads a private view through the repository
MCP and returns its verdict with opaque evidence references. The daemon records sequenced audit
metadata and validates each reference against the same call. [Repository review workloads](../repository-review-workloads.md)
