# Database and migrations

SQLite holds the state the operating system cannot rediscover: tasks, workflows, queues,
reviews, schedules, settings, and other durable records. It does not hold the live session
map. On startup, the daemon rebuilds live sessions from terminal discovery and SDK restore,
then reconciles durable records against that observed state.

[`src/server/db.ts`](../src/server/db.ts) is both the schema and the upgrade path. It opens
the database, creates base tables, and applies additive migrations for existing installs.
The daemon composition root acquires `$MISSION_HOME/daemon.lock` before calling `openDb()` or
running any migration. That process-lifetime OS lock, rather than the API port, makes the daemon
the only SQLite writer for a state home. If ownership is unavailable, startup reports the
current owner's PID and port and exits without opening the database. Other processes, including
Foreman and MCP, use loopback HTTP.

The practical implication is that a schema change is not just a new-table change: it must
also open safely against an operator's existing database. Keep the migration beside the
schema and create dependent indexes only after the columns exist.

Schema 164 indexes workflow image paths, retained command keys, rejected Persona
operations, pull request actions and open runs per binding. An index on run ID and event
time lets the daemon recheck recent activity before cancelling a blocked run.
Delivery state, attempt state and workload indexes support retention page checks.
The JSON indexes guard malformed historical rows.
Shipping checks at most 128 active bindings per page, yielding between pages. A
partial index lets it skip archived bindings. Each pass stops at the last binding
row ID present at its start. The read-only worker validates cold gates in batches
shared by overlapping polls. The daemon accepts a result only while its original
cache reservation still exists. A live pass skips gates pinned to other PRs and
checks observations for the remaining owners. Before releasing the veto it verifies
that the writer's change count and the registry's observation revision still match.
The registry tracks changes to PR URLs, PR states, exit status and poll results,
including the first negative poll. Comparing revisions avoids a second walk of
all observed sessions. An unrelated change can also force a retry.
After three retries or a failed gate read, Shipping defers the merge to a later sweep.

The writer's SQLite TEMP table holds a run ID, pending request ID, PR key, entry
time and wait reason. Large owner sets can spill to disk without forcing another
validation of the fingerprints.
Connection-local triggers invalidate the entry on status, phase or gate edits, run
replacement and deletion. A rollback restores the previous decision. Local Inspector
checks keep up to 16 output digests and their pass or no-pass decisions. The latest
attempt and submission are always read again.

Dashboard and MCP run pages, evidence audit aggregates and retention candidate discovery
use a [workflow reader](../src/server/workflows/read-worker.ts). Indexed status checks can
skip an empty sweep. Even one potentially eligible run sends discovery to the worker.
It opens a read-only SQLite connection and takes one WAL snapshot per request. A failed
query closes its snapshot and rejects only that request. Retention
returns candidate IDs and cursor positions. Only stale blocked candidates need a live
Shipping check. The daemon checks one binding immediately before cancellation and yields
after at most four candidates. The cursor advances past protected runs too.

Before each legacy deletion page the worker uses the completion-time and ID index
to check for enough newer eligible runs. A binding reset can move a candidate into
the protected set without changing its timestamp. The daemon compares its connection's
SQLite change counter across the worker read. It defers the run if three consecutive
reads overlap writes. A failed count defers that run, continues to later
candidates, and preserves notifications for earlier commits. The first unfinished deletion page records `retention_delete_keep`
in the same transaction. A non-null value distinguishes a partial deletion from
intact history. Partial runs do not count toward the legacy floor. A later sweep
can finish an interrupted deletion at the same or a lower floor. An increased
floor requires enough newer intact runs. The age cutoff and reader checks still apply.

The daemon commits at most four submission packets per transaction. It validates
historical images and text artifacts in pages of 64 per ledger and submission,
then prunes their bodies in pages of the same size. Current intake limits still
apply to new captures. Fully pruned manifests can exceed those counts. If the
manifest would exceed the snapshot byte limit, the ledger keeps the metadata and
the snapshot keeps the complete counts and byte totals. After interruption the
daemon reuses the stored summary and prunes any remaining bodies.
Other ledgers, including attempts, events and delivery turns, drain in batches of at most
512 rows per table. Retention validates each packet before cancelling its queued
readers or releasing its snapshot claim. A malformed later page leaves that claim
active and the snapshot available. A failed compaction prevents history deletion.
Before deleting a page the daemon checks each submission for unreleased snapshot
claims and queued, running, retrying or waiting attempts, even without a workload.
Archiving cancels waiting session actions. An older terminal run may still have
one recorded as waiting. Its action snapshot distinguishes it from a waiting
repository reader, and the observer cannot resume it.
The submission ID is the claim primary key, so a transaction can release at most
four claims. A partial index locates live delivery turns.
Compaction revisits receipts for previously pruned payloads after interruption.
The next ledger read deletes discarded receipts and schedules any remaining pages.
Deletion drains turns before removing their parent to bound cascading deletes.
The daemon yields outside the transaction, then checks policy and eligibility before
continuing. Compaction rebuilds totals from each packet's pruning summary on restart.
Deletion starts at the oldest remaining submission and removes the run last. Releasing
a reservation reclaims its staging row in the same transaction if no reference remains.

Command cleanup streams directory entries, checks each key by
index and yields after at most 64 entries. A failed directory read or temporary
file removal logs the error code without the storage path. The next sweep
retries the leftover entries. The retained image reference
check and rename into trash stay together on the daemon so captures cannot race the move.

`workflow_decision_recording_order` (schema 104) gives human input answers and direct run
decisions a shared sequence within their recording transactions. Each sequence entry is
removed with its source row. See
[decision ordering and the freeze cutoff](workflows.md#operator-decision-cutoff).

`workflow_run_retained_review_answers` (schema 105) links a departing session's eligible
answers to its active run before the attachment changes. The original review stores the
answer and attribution. Deleting a run or a review removes its links.
`workflow_run_review_attachment_boundaries` (schema 106) records the start time and
recording order of the current attachment. The live history and the links saved at
detachment use that same boundary, so returning to a session does not admit answers
recorded during the gap.
For a run reattached before the boundary was stored, the reader uses the latest
`binding_reattached` event time. Answers at that timestamp lack proof they followed the move.

`workflow_run_intent_adoptions` (schema 132) is append-only. Each row is a later intent the
operator applied to a run in progress, numbered within the run. The run reads its newest row
instead of `workflow_runs.intent_json`, which stays write-once. Only a row's `criteria_json` is
written later, once, by the first round that compacts it. Rows go with their run. See
[a run adopts an approved intent](workflows.md#a-run-adopts-an-approved-intent).

`workflow_publish_handoffs` (schema 176) records the outcome of
[Cancel and open PR](workflows.md#workflow-attention-preview) in the same transaction that
archives the binding. Existing databases start with an empty table. The request ID identifies
retries, and the session ID and conversation key keep a pending packet with its original owner.

`workflow_definitions.engine`, `workflow_definitions.copied_from`, and the shared views
`workflow_owners` and `workflow_open_runs` (schema 196) prepare the database for multiple workflow
engines. Existing definitions are marked `engine = 'v1'` and `copied_from = NULL`, and the unique
name index moves from `(normalized_name)` to `(engine, normalized_name)`
(`idx_workflow_definitions_engine_normalized_name`) so separate engines may hold same-named
workflows without colliding. `workflow_owners` exposes every non-archived binding
(`engine, binding_id, workflow_version_id, note_key, session_id, session_cwd, repo_root, trigger_mode, state`),
and `workflow_open_runs` exposes every unfinished run
(`engine, run_id, binding_id, note_key, session_id, session_cwd, repo_root`). Both views are dropped
before base schema DDL runs and recreated as the final step of `migrate()`, so future table rebuilds
never collide with views defined over them.

`sdk_sessions.remote_control_wanted`, `remote_control_bridge_id`, `remote_control_url` and
`remote_control_changed_at` (schema 172) record [Remote Control](sessions.md#remote-control) on an
Agent SDK session: whether the operator turned it on (`0` by default), the remote session a
relaunch reattaches, the operator's private link, and when it last changed. They are written only
after the driver answered, and an off clears the remote session and the link. A close the driver
did not confirm as the session ended clears the link and the want but keeps the remote session id.
A fresh database declares them in its `CREATE TABLE`; an older one gains them with `addColumn` and
no backfill, so it opens with every row off.

`reviews.via` (schema 177) records how an answer reached Mission Control when it did not come
from the dashboard: JSON naming the Remote Control turn that answered it (session, command id,
the phone prompt and, once the turn's transcript row is read, the device). The daemon writes it in
the same transaction as the resolution and fills in the device later. It is nullable with no
backfill, so every older answer reads as answered from the dashboard. See
[the phone inbox](sessions.md#working-through-the-inbox-from-the-phone).

`reviews.workflow_decision_verified` (schema 107) records whether the desktop verified
the operator's answer. The daemon writes it with the review resolution. Existing answers
have no verified attribution under this mechanism.

`claude_rate_limit_cache` holds one validated snapshot of Claude's last reported subscription
windows, including each window's recording time. The Registry restores it before serving a
snapshot; terminal statusLine and SDK usage reports update the same record. Expired readings
remain available as explicitly historical UI data and are excluded from current quota. This is
independent of the usage ledger and never contributes dollars or tokens.

`reports` (schema 46) holds every [agent report](sessions.md#agent-reports), one row per posted
report, never deleted. It is created in `migrate()`, so an older database gains an empty table on
its next open. `seq` is the number in the public id `r-<seq>`, assigned by AUTOINCREMENT so no
number is handed out twice. Each row copies its author's display name, resident profile, task and
repository at post time, so a report can be drawn after its session is gone; nothing prunes it on
eviction. A replacement points at its chain's first report (`root_id`) and sets the replaced
row's `superseded_by`. `read_at` and `read_by` are written once, by `ReportManager.markRead` in
`src/server/reports.ts`, the table's only writer. `announced_as` (`back` or `working`) and
`announced_at` are written once, when the report's notification wording is settled, and stay null
on a report read or replaced before then. `counted_in_digest_at` (schema 49) records when an Away
return digest counted the report, so it raises no notification afterwards. It is written when a
dashboard claims that digest; until then the mark is held in memory, like the digest itself. `follow_up_task_id` and
`published_archive_key` stay null until later phases write them. An attached document is copied to
`<state home>/reports/<id>/`, outside the database.

`report_mutes` (schema 50) holds one row per muted report author (`author_key`, the key its
reports carry), with the name it was muted under and when. It is created in `migrate()`, so an
older database gains an empty table on its next open, and nothing is muted until the operator
mutes an agent. `ReportManager.mute` inserts a row and `unmute` deletes it; neither touches
`reports`, so a mute never marks a report read. Settings > Reports' guidance is not here: it is the
`reports` entry in `app_config`.

`session_blockers` (schema 25) holds one durable [session blocker](sessions.md#blocked-sessions)
per note key, the same key that carries notes, goals, invites and standing instructions across
restarts, with the bound `task_id` recorded for reference. It is created in `migrate()`, so a
schema 24 database gains an empty table on its next open. The Registry loads it at
construction, moves a row on every note-key rotation, deletes it when the task it was reported
for reaches a terminal status, and prunes a key no session has held for the goal pruning window.
`last_held_at` records when a live session was last seen holding the key, so that window counts
observed absence and a restart does not reset it.

`session_awaitings` (schema 44) holds one [declared wait on a background process](sessions.md#sessions-awaiting-a-background-process)
per note key, with the bound `task_id` recorded for the terminal-task clear. It is created in
`migrate()`, so an older database gains an empty table on its next open. The Registry loads it at
construction, moves a row on every note-key rotation as it moves a blocker, and deletes a row on
the session's next turn, when the session is removed after it exits, after three minutes with no
live session holding its key, on a clear, and when its task reaches a terminal status. A blocker replacing a wait deletes the wait's row in the same
transaction that writes the blocker.
`settled_at` records when the declaring turn was seen to end, which is what tells the wake from
the rest of that turn: a reading that leaves the session's turn for idle, or, for a wait declared
while the session already read idle, the first time its hooks or its transcript report it idle
after the declaration. `pending_nudges` holds one entry for each delivery Mission Control's own
automation claimed into the session while the wait stood, or in the ten minutes before it was
declared with its prompt not yet back from the session, and that has not yet started its turn,
with the delivered text's fingerprint, so the turn whose prompt it is reads as that nudge rather
than as the wake, even when deliveries overlap, another message starts a turn first, or the
daemon restarts in between. A delivery that provably never landed is removed. An entry carries
`contestedBy`, the ids of a person's own messages in exactly the same words sent through Mission
Control while it was pending, and while any stands the turn whose prompt matches it is read as the
wake. A message that provably never landed removes only its own id, so a duplicate that fails,
even after a daemon restart, leaves an earlier message's claim in place. `undecided_turn`
marks a turn that started while a delivery was pending and whose prompt has not been reported
yet, so a restart before that prompt arrives can still decide whose turn it was.
`redeclared_in_turn` marks that the session declared its wait again during that turn: the turn
is still decided, so a delivery that started it is used up, but it no longer ends the wait.
`session_id` is the last session seen holding the wait, so a clear with no live holder (a prune
after a restart) still files its `session_awaiting_cleared` row under a
session.
`judged_turn_at` is the transcript time of the latest turn start the wait has already judged,
so a transcript turn marker is compared in the transcript's own time rather than against when a
sweep happened to look, and a turn already judged is not judged again after a restart.

## Full-database recovery points

Mission Control creates verified recovery points for normal operation and schema upgrades. See
[Backup and restore](sqlite-database.html#backup) in the database field guide for the authoritative
backup, retention, validation, failure-handling, and offline-restore procedure.

Backup status appears on the Backups tab of **Settings > Storage**: the interval, the count, age
and size limits, the copies that are always kept, Back up now, the last success and last failure of
each kind, and the kept copies with their total size. The Overview tab's Problems list names a failing
capture until a capture of either kind succeeds. A space failure includes recovery guidance.
Both tabs warn when more than two intervals have elapsed since the last scheduled success
or the start of scheduling. A manual success leaves that
warning in place. See [Storage](storage.md#backups).

Failed scheduled backups also raise a `database-backup:scheduled`
[system alert](attention-and-alerts.md#system-alerts-preview) in the Attention Inbox automatically
(persisted even while the `system-notifications` preview is off, surfaced when it is on), with a
stable failure fingerprint so repeating failures collapse in place, **Acknowledge** / **Remind me
later**, **Retry**, **Open backup settings**, **Fix with agent**, and automatic resolution as soon
as a scheduled or manual backup succeeds.

### The backup an update takes

A build cannot be rolled back once it has migrated the database, because the previous build refuses
the newer schema. So the backup, the step that depends on free disk space, runs before the update
commits:

1. **Before the app quits**, the updater asks the downloaded build whether its backup would fit
   (`dist/server/prepare-database.mjs --check`, read-only). A shortage stops the update with the
   space needed and available, and the current version keeps running.
2. **After the app and its daemon exit, before the installed app is replaced**, the update helper
   runs the same program with `--prepare`. It holds the state lock, takes the pre-migration backup
   with the usual redaction and validation, and does not migrate. Any failure restores the previous
   version, which finds its database untouched. There is no time limit: the helper waits for the
   process to exit, so a slow backup of a large database is never taken for a failure.
3. **After the commit**, the new daemon migrates. It reuses the backup named in
   `database-prepared.json` only while the database file is exactly the one that was copied. After
   any later write it takes its own backup first.

The backup needs twice the database's size plus a margin: 10% of that size or 64 MiB, whichever is
larger. An update driven by a build from before this
order does not run step 2. For that one update, the new build makes the check itself before it
confirms readiness, and a shortage makes the old helper roll back.

If a daemon still cannot back up or open its database, it writes the reason to
`database-startup-failure.json` in the state home and removes it once the database opens. The app's
startup screen shows that reason in place of "Getting your workspace ready". The daemon is retried,
so the app continues on its own once there is room. Both `prepare-database.mjs --prepare` and a
failed pre-migration backup in `openDb()` also record a best-effort `database-backup:pre-migration`
entry in `$MISSION_HOME/diagnostics/boot-notifications.json` (`--check` remains strictly read-only
and writes nothing). When a rolled-back or subsequent daemon starts, `ingestBootHandoff()` raises
that alert in the Attention Inbox automatically, and a later startup that completes the migration
auto-clears it.

## Recovering the product database

Use the supported recovery command from a current Mission Control checkout. Pass the absolute
path to the candidate's `harness.db`; adjacent `-wal` and `-shm` files are included when present.

```sh
npm run recover:database -- /absolute/path/to/backup/harness.db
```

The command requires the managed-install receipt and verifies that its app bundle has the exact
identifier `com.mission-control.app`. It stages and validates a copy with SQLite `quick_check` and
`foreign_key_check` before disturbing the app. It then discovers the current daemon from fresh
`daemon.lock` metadata plus `/api/health`, proves that daemon is a descendant of the exact
receipt-verified app process, and signals only that freshly re-identified PID after asking the app
to quit. It does not inspect or infer a launchd configuration.

Recovery waits for the daemon to close SQLite and release the kernel-held state lock, then holds
that same lock while it snapshots and replaces the database. This is the only supported offline
exception to the daemon-only writer boundary. (The update's backup step above holds the same lock
but writes no database content.) A bounded operation lock serializes complete
recovery invocations through relaunch health, while a separate kernel-held ledger lock serializes
every ledger mutation, including health and retention bookkeeping after the daemon lock is
released for the relaunched app. A bounded ledger under
`$MISSION_HOME/database-recovery/` prevents the same successfully applied candidate from being
applied twice, permits a byte-identical retry after a failed attempt rolled back, and keeps rollback
material for the five most recent recoveries. The command attempts one app launch and reports the
dynamically observed daemon PID, port, and version only after health succeeds. A failed install
restores the prior files, relaunches the app once, and confirms health. A failed relaunch restores
the prior files without launching a second time. A later rollback-retention or ledger-cleanup
failure is reported as a warning and never reverts a database whose health was already confirmed.
The same non-reverting warning policy applies when the final applied-state ledger write fails after
health confirmation; the ledger stays fail-closed at `installed` instead of stopping a healthy app.

To deliberately restore the retained pre-recovery snapshot, use the recovery id printed by the
first command. Rollback goes through the same validation, stop proof, one-launch, and health path.

```sh
npm run recover:database -- --rollback <recovery-id>
```

The ledger fails closed at 100 attempts instead of discarding idempotency history, so both retained
material and supported recovery volume have explicit bounds. The flow runs as the current user and
neither installs a privileged helper nor changes database ownership.

This page is an orientation aid. The authoritative requirements for database changes,
append-only identifiers, and ledgers are [Database changes](agent-guides/change-contracts.md#database-changes),
[Persisted identifiers](agent-guides/change-contracts.md#persisted-identifiers), and
[Ledger tables](agent-guides/change-contracts.md#ledger-tables).

One family of tables is deliberately not durable state. `archives`, `archive_artifacts`,
and `archive_search_segments` are a derived index of the [archive library](archives.md) on
disk: they hold no foreign keys to tasks or sessions, no evidence bytes, and nothing that is
not already in a bundle. Deleting them - or the whole database - costs a background rebuild
and nothing else. A label, annotation, or ownership flag stored only in those rows would be
lost the first time the index was rebuilt, which is why none may be added.

`pipeline_runs` is in that same family and arrived with the same rule. It projects what an
external SDLC engine's own state files say about each feature it is driving, for the
repositories an operator consented to - so every column is derived from files still on disk
under that engine's control, and deleting the table costs one refresh pass. Nothing may be
stored there that is not already in those files: an operator's own note or label would be
lost the first time the projection was rebuilt, and belongs on a task. It declares no foreign
key, holds rows only while consent stands, and is described in [Pipelines](pipelines.md).

`pipeline_events` sits beside it and is the exception in that family: an append-only ledger of
every engine event Mission Control has observed, and the one thing the pipelines integration
keeps that its files cannot re-derive. The engine persists 76 of its 104 event kinds to disk,
so for the other 28 an event pushed to `/ingest/conductor` is the only Mission Control record
anywhere. It is still bounded and still consent-scoped: rows are retired with the run they
describe and with the repository whose consent authorised writing them, plus a per-run cap.
Nothing in the projection is derived from it - a run's group, steps, halt and cost all come
from the engine's files - which is what keeps a duplicate row a diagnostic wart rather than a
wrong figure, and what settles every convergence question in favour of an extra row over a
dropped event. Its key is in
[Persisted identifiers](agent-guides/change-contracts.md#persisted-identifiers).

The `pipeline_commissions`, `pipeline_commission_attempts`, and
`pipeline_commission_events` tables are durable state of a different kind. They preserve one
Mission Control-owned task commission across ordered provider Engineer attempts, keep one
run-local replay cursor per attempt, and retain a bounded opaque authoring ledger. The attempt
table keeps the full audit, while commission JSON and SSE projections carry only the 20 most
recent attempts. Their projection can be reconciled through the provider's sanctioned replay
command, but it is not rebuildable from implementation worktrees and must not be treated as a
disposable cache.

`task_source_writeback` is a ledger of a third kind: one row per write-back a
[task source](dispatch-and-backlog.md#writing-back-to-the-source) owes an item it swept.
Its rows deliberately **outlive the tasks that caused them**, and hold no foreign key to
one. A delivery is enqueued when a fact is observed - a pull request linked, a task
completed - and attempted later, by a worker, possibly after a restart; the task may be
gone by then, and "a pull request opened for this" stays true regardless. So the payload is
a snapshot of what was true at observation rather than a pointer to a live row, and nothing
on this table joins back to `tasks`. That is the same stance `task_source_seen` takes for a
different reason: there it is "a task you deleted stays deleted", here it is "a fact you
observed stays true". Its unique index over
`(source_id, external_id, signal, action, dedupe_key)` is the idempotency guarantee that
makes a restart, a re-observed pull request and a repeated poller tick all cost nothing, and
`signal` and `action` are therefore
[append-only identifiers](agent-guides/change-contracts.md#persisted-identifiers): renaming
one orphans every undelivered row written under the old spelling.

`archive_capture_jobs` sits beside them and is a different kind of table again: local
coordination for archives this daemon is still WRITING, one row per archive a task work episode
owes, holding the reserved archive identity, the directory that row covers, and the checkout
locators a resumed capture needs. A scout episode owes exactly one, so its row covers the
episode; a plan task owes one per plan directory it wrote. It refers to
task and session ids as values and has no foreign key or cascade to either, because a published
archive has to outlive both. Losing it loses the ability to resume an unfinished capture, never
the ability to read a finished one.

## Idle online backup completion

`database-backups/online.ts` wraps the native SQLite backup used by captures and restore
verification. On 2026-11-20, a standalone `node:sqlite` probe on macOS 26.6.2 with Homebrew
Node 26.7.0 observed a completed native copy at one second while the await continuation
had not run. The await resumed after a JavaScript callback at about 1002 ms. This observation
is specific to that verified environment; it does not establish the same timing on other
platforms or Node versions.

A referenced 10 ms timer exists only while the
backup is pending and is cleared on success or failure. This preserves the online snapshot
and its WAL semantics; it neither changes the scheduling clock nor times out a still-active
SQLite operation. `test/database-backup-idle.test.ts` exercises an otherwise quiet child
process with a parent watchdog and verifies that the helper leaves no timer behind.

## Spoken delivery

Schema 61 reserves each accepted spoken outbox ID in the enqueue transaction. The ID survives
retirement and recall. The upgrade seeds IDs from live spoken turns and retained delivery records.

Schema 60 adds the nullable `reviews.filed_by_voice_at` timestamp. Filing a blocking ask by
voice sets the timestamp, message wait mode and MCP detach stamp together. A compatible
child can recover its receipt on a later poll, including after daemon restart. Existing
reviews start with a null timestamp. A legacy duplicate receives a conflict once voice has filed the ask, preserving the receipt and its answer delivery.
The migration also marks existing reviews
with `voice_conversion_blocked` because an older daemon may already have promised a
blocking answer. Issuing a call response or receiving a poll without the conversion
capability sets that marker for the review. The hold lasts between polls and across restarts.

A new spoken outbox row records the pending calls it encountered in `spoken_turn_review_waits`
in the enqueue transaction. A capable child polling later can file its ask while those words
are still queued in its conversation. Deleting the turn also deletes its review links.

Schema 55 records the original words, composition time, and receiving work-cycle generation on
spoken outbox rows. The first claim fixes the delivery text. At handoff the daemon records the conversation key
and generation on the outbox row, alongside the time the transport reached its write guard.
Confirming delivery and retiring the row atomically carry this time into `session_work_cycles.spoken_hold_since`
and set `spoken_hold` if that generation is still current. A delayed Stop timestamped before the guard leaves the receiving turn active. Completing
the work cycle clears the hold in the same write that advances its generation.
Once the SDK acceptance guard or terminal pre-paste guard stamps the claimed revision, the
daemon mints a handoff UUID on the outbox row. That UUID identifies the reservation in
`session_spoken_turns` and travels with the runtime receipt. The outbox stamp and transcript
reservation commit in one transaction before the transport writes. Recovery clears a legacy
stamp whose reservation is missing. Its uncertain outbox row still awaits the operator, and
marking it sent cannot establish a receiving turn or hold Foreman. If a discarded capture is
replayed with the same outbox ID and revision, it receives a new UUID. A late receipt from the
first handoff cannot retire the new row or confirm its reservation.
A claim from the guarded delivery protocol records `spoken_requires_guard`. If the daemon restarts
before any handoff stamp or reservation exists, it returns the composed message to the queue.
A partial stamp or a legacy claim without this marker remains uncertain. After the guard, the ledger can
bind the spoken words even after the pending row retires. For databases from earlier builds
of this phase, an SDK client UUID can identify its native turn directly. A terminal binding
needs its saved file and prefix proof to display the disclosure, even if the native ID and
words still match. Older terminal bindings without that proof display the transcript text.
A legacy reservation with only a text match lacks proof that its attempt reached handoff.

The Claude and Codex SDKs receive the reservation UUID as a user-message identifier on
every spoken handoff. For a transport without client identifiers, binding by text requires
a runtime delivery receipt for that specific outbox revision. The daemon records the receipt in the
same transaction that retires the delivered outbox row. A retry, discard, or operator marking
an uncertain attempt sent cannot supply that receipt. A confirmation without a recorded receiving
generation also leaves the current work cycle alone. After restart, a guarded uncertain terminal
attempt still contests a later delegated or review delivery of identical words until settlement.

A runtime receipt for text-only delivery also records its confirmation order in the ledger.
The transcript stream compares its last confirmed reservation ID with the reader's receipt.
When confirmation changes the attribution of bytes already read, the open dashboard refreshes
its window and previously loaded pages. Reconnecting after that receipt uses the same check.

For SDK messages, `message_ts` records that the daemon saw the client UUID and matching payload
in the native transcript. A reserved UUID alone leaves this field null. Abandoning an unconfirmed
attempt sets `abandoned_at` once. Startup gives existing orphans the same reconciliation window.
At handoff each reservation records the harness, working directory and available transcript path.
After 24 hours the hourly sweep can reopen a terminal or SDK transcript even after eviction or
restart. If the file appeared after handoff, the harness can locate it by the native conversation
ID and working directory. Live bindings and persisted SDK sessions also cover older reservations.
Cleanup checks the distinct transcript locations from every saved handoff in that conversation,
including newer handoffs still inside their receipt window. Before expiring an unobserved SDK
payload it yields between pages, then rechecks the saved locations, file revisions and eligible rows.
An unchanged SDK-only file can reuse a complete scan for the same receipt IDs. A missing,
unreadable or changing file is retried later.
Hourly terminal cleanup prepares prefix proofs in the worker and rechecks the revision before binding.
Archived scans bind only spoken receipts and respect native turns already claimed by other senders.
Delegated and review deliveries bind against the live transcript.
Pending uncertain attempts remain available for the operator to resolve.

For a confirmed transport without client identifiers, a file created after reservation
supplies the starting boundary only if its creation millisecond is strictly later than the reservation.
The first binding saves that file's identity at offset zero in the same transaction as the
native message ID. For an existing file, the handoff hashes through its captured offset.
Before reserving the next spoken handoff, the daemon reconciles earlier receipts one transcript
page at a time and yields between pages. The guard checks the outbox claim, transcript revision
and competing senders before it records the reservation. A worker failure and a changed file
revision at the write guard count toward the same
three-attempt limit. The outbox records the count across restart. Between attempts the
message is queued and can be recalled. After the third failure, the daemon releases the pending
hold and tells the operator they can repeat the message.
If the writer appends during the read, a second matching hash through that same offset
confirms the prefix when the file revision stays stable throughout that second read. A change
during confirmation requires a fresh capture. A replaced file or changed prefix invalidates a text-derived disclosure.
The live dashboard and backward history pages verify visible text-bound receipts in a worker.
Each page requests its distinct handoff offsets and its fixed end. If the file grows during
verification, matching proofs on either side of a reread validate the original page while the
writer continues appending. A changed prefix or replaced file invalidates the disclosure.
A visible match can require a search from handoff through older pages. The daemon yields between
those pages and rechecks the file revision before binding. An unrelated append needs no disclosure proof.
Retrying or discarding an uncertain attempt removes its unconfirmed text-only reservation.
The same transaction records the conversation and fingerprint in `session_spoken_releases`.
The first native binding moves pending releases and reservations in one transaction, combining
duplicate fingerprints at the destination. The next ledger read rechecks competing deliveries and acknowledges that release atomically,
including after restart. Marking an uncertain terminal turn sent atomically drops its payload
and transfers the fingerprint, original handoff time, offset and prefix proof to
`session_other_sends`. The sender claim follows the conversation's first native binding and
expires with the normal 24-hour send window. A later identical delivery remains contested
unless the daemon can verify distinct earlier occurrences within its 512 KiB synchronous read
budget. Neither manual settlement nor this arbitration establishes a Spoken disclosure.
Startup also removes orphan payloads left by earlier builds. An older file of unknown
size cannot establish which turn was spoken.

## Repository review compatibility

Schema 62 stores Persona grants, frozen graph fingerprints, workload ownership and body-free
query records. Historical graph JSON is preserved byte for byte. Missing access resolves to
`none` when read. A daemon encountering a newer schema stops before applying schema changes.

For a writer-disabled deployment or rollback, use a build that understands schema 62 and
switch off the Persona repository access flag (on by default). Existing runs and their repository citations
remain readable. A pre-migration backup predates later operator changes. Restoring it is
disaster recovery. Downgrading a live database to a build that cannot read its citations is
unsupported.

## Terminal dispatch recovery

Schema 68 stores the names missing at terminal launch so discovery can bind the warning to
the session. Schema 69 records the pinned receipt identifier and its deadline on a dispatching
task before the daemon submits the terminal command. Acknowledgement or failure clears that
field in the same transaction that records the outcome. After an interrupted submission,
startup uses the receipt to check whether the wrapper could still be running. Existing tasks
upgrade with an empty receipt field.

## Workflow resumption failure streak

Schema 71 adds `workflow_runs.resumption_failure_json`, the resumption failures the sweep has
seen in a row for one run, counted two ways: failures of the current reason, and failures of any
reason. It records which branch failed (`resumption_failed` for a parked `waiting_for_session`
run, `evidence_readiness_resumption_failed` for an evidence-readiness handoff), the submission,
a fingerprint of the full error, two counts, and a `pending` flag. `count` is the run of the
current reason; `consecutive` is every failure since that branch last succeeded on the round,
whatever the reason, and also paces the log and caps Timeline entries. Both branches keep a
streak, and a failure on one branch never continues the other's counts. Only the parked-run
branch uses them to block: after eight identical failures, or 32 consecutive failures of any
reason, it blocks the run and clears the streak in the same transaction. An evidence-readiness
streak only paces the summarized log lines and Timeline entries and is never blocked on. The
streak is stored so both parked-run counts survive daemon restarts.

Before each attempt on a run with a streak, the sweep marks it `pending`, and only a failure of
that attempt replaces it with the next count. A pending streak is never continued, so a success
whose clear failed, or an attempt a restart interrupted, starts the count over instead of
blocking early. Either branch clears its streak when its attempt stops failing. Any other run
the sweep reaches, one that is neither `waiting_for_session` nor in an evidence-readiness state,
has its streak marked `pending` and then cleared on that pass, so a clear that fails still
cannot be continued if the run returns. A failure from an attempt whose round was superseded
while it ran (a resubmission opened a newer one) is not counted against the newer round. The
sweep skips runs whose binding is being transferred and runs the evidence-preparation recovery
owns before either branch, so their streak is left as it is until they reach one of those
states. A run that moves from `waiting_for_session` into an evidence-readiness state is in the
readiness branch from then on, so a readiness failure records a new streak there rather than
clearing. Existing runs upgrade with no streak.

### Same-session stacked pull requests

Schema version 111 adds `work_episode_sibling_prs`: the pull requests a ship session's agent was
observed creating in its current, task-bound work episode, so the task can wait on the ones beside
its primary. The table is created empty on upgrade; nothing is backfilled. See
[same-session stacks](inspector-and-shipping.md) for the behavior it records.

### Storage usage ledger

Schema version 114 records the resolved directory for individual storage unit measurements in
`storage_units.resolved_root`. Older rows use the directory recorded by their full walk.

Schema version 110 adds `storage_units`, keyed by relative accounting path with
allocated bytes, measurement time, source and unit-walk timing, and
`storage_reconciles`, the newest 200 full walk results and their drift detail.
`storage_top_level_directories` marks measured directories by unit key so a
subsequent walk can distinguish a vanished directory from a vanished root file.
The history row includes the monotonic elapsed time in `duration_ms`. Older
rows use the nonnegative difference between their wall-clock timestamps.
A singleton in `storage_ledger_adoption` saves the start, finish and duration of the most
recent adopted walk in the same transaction as its units. This preserves seeded
state and measurement timing beyond the 200-attempt history limit. An existing
ledger with retained adoption history seeds this row from its latest adoption.
`storage_ledger_update` stores the displayed update time in the same transaction
as a unit flush. This preserves the time of a deletion after its unit row is
gone. A full adoption clears that timestamp and supplies the new finish time.
A singleton in `storage_retained_walk` holds the last walk-only measurement
and its update time when the preview turns on. This preserves the displayed
figures when hard-link ownership is unresolved or a later inventory would
change the displayed sizes. Adoption clears that singleton
in the same transaction that saves the unit sizes.
The singleton in `storage_schedule` stores the baseline for automatic checks.
A ledger walk records its start and sets `handed_off` to zero in one transaction.
Once shutdown stops walk admission, the daemon writes the final baseline with
`handed_off` set to one. Recovery checks both this marker and the immediately
preceding generation from the state-directory lock. A live baseline may
survive failed writes after deactivation. Such a row, including one from a
preview database that predates the marker, requires a full interval from boot.
A walk first commits a history row with its start time.
Completion updates that same row and commits adopted units in one transaction. Other dirty units are flushed every 30 seconds and on shutdown.

### Guarded managed checkout return

Schema version 112 adds `managed_return_intents`, one write-ahead row per destructive
attempt on an ended managed episode's checkout, and `managed_release_receipts`, the
immutable record of a native pool release written with the slot's availability. It also
adds `return_state`, `return_hold`, `returned_at` and `released_path` to
`managed_episode_checkouts`. Existing rows upgrade with no return state, which means the checkout
has not been returned. Only a checkout row that also records an end request
(`end_requested_at`) is a pending return obligation; a legacy row without one is never selected
for return. [Worktrees and checks](worktrees-and-checks.md) describes the return itself.

### Work streams

Schema version 181 adds the `work_streams` table (`id`, `name`, `name_key`, `color`, `status`,
`first_task_at`, `created_at`, `archived_at`, `updated_at`) with unique case-insensitive
`name_key` across both `open` and `archived` statuses and stable indexes for open (`id ASC`)
and archived (`archived_at DESC, id DESC`) pagination. It also adds nullable
`tasks.work_stream_id` (followed by `idx_tasks_work_stream_status` on `(work_stream_id, status)`)
and nullable `ensemble_runs.work_stream_id` launch context with no backfill, so existing tasks
belong to the Default stream (`NULL`). Unlike `work_unit_id`, `work_stream_id` is mutable and
stamps `first_task_at` once when a task joins a named stream.

Schema version 191 widens the `work_streams.color` `CHECK` constraint from the original six
`REPO_PALETTE` colors to the 18-color `WORK_STREAM_COLORS` palette by rebuilding the table in
place inside the migration transaction, preserving all existing work streams and their stored
colors.

### Scoped workflow stage exceptions

Schema version 183 adds `workflow_stage_exceptions` for run-scoped exception receipts and
nullable `workflow_node_attempts.failure_kind` for classified execution errors. Earlier
attempts keep a null classification and existing disabled-member records remain readable.

### Spend context

Schema version 186 records what each charge was for. It adds nullable `usage_ledger.effort` and
`usage_ledger.effort_source`, nullable `usage_sources.effort` (the effort a rollout reader last
saw, so a resumed read keeps it), and the `spend_context` table. Existing rows keep empty effort
columns, which means the level was not recorded. When one charge bills several models, only the
model that was asked for carries the effort, because nothing reports a level for a helper model.

`spend_context` holds one row per automation run, keyed by `(role, run_id)`, the same pair as the
run's `usage_ledger.note_key` and `window_end_ns`. `link` is `exact` when the caller stated the
purpose and `matched` when it was worked out from workflow history. The first row written for a
run wins, so a retried report changes nothing. `workflow_name` and `judge_name` are display names
saved with the row, because workflow history is deleted sooner. A matched row takes the
workflow's name as it was when matched. The row is written in the same transaction as the ledger
rows and pruned with the last of them. `call_id` names the workflow call that made the charge,
which is how a verdict reaches its row; the partial index `idx_spend_context_call` serves that
lookup.

Each workflow retention sweep starts with `matchPastJudgeSpend`, before it deletes any history, so a
restart matches past runs while the history that names them still exists. The sweep runs once
sessions have been found after a start, then hourly. Matching works through older
`workflow:persona` runs in batches of 100. Each batch commits its rows together with the
`spend.pastJudgeCursor` entry in `app_config`, so a restart continues where the last batch ended.

### Workflow review ownership

Schema version 187 records the task and work unit that own a workflow binding. For an open
run moved by an older daemon, the migration checks the original conversation before assigning
ownership. Ambiguous matches stay unassigned. Past events keep their unknown owners.
Separate attachment and review rounds let a changed checkout invalidate earlier evidence
without resetting the judge repair limit. See [session loss and review ownership](workflow-system.md#session-loss-and-review-ownership).

### Cost summaries

Schema version 188 adds small tables that hold cost by day, task and pull request. The raw ledger
keeps 180 days, and these keep everything. They are created empty and filled after startup, so an
upgrade does not wait for them. The [cost dashboard](sessions.md#cost-dashboard-preview) reads them.

| Table | Holds |
| --- | --- |
| `cost_daily` | One row per day, source, owner and description, with cost, runs, tokens and verdict counts. Cost is in whole billionths of a dollar |
| `cost_dims` | Each distinct description once: part, provider, model, effort, workflow, judge, round and how the charge was linked |
| `cost_tasks`, `cost_links`, `cost_prs`, `cost_names` | Copies of tasks, their conversations and pull requests, and display names. Deleting the original keeps the copy |
| `cost_pr_files` | What each settled pull request changed, file by file |
| `cost_allocations` | Each pull request's share of a task's or plan's cost. One task's shares add up to 1, or there are none |
| `spend_shares` | For Inspector and Foreman runs from before `spend_context`, the pull requests or conversations each is split across |
| `cost_dirty`, `cost_state` | What is waiting to be recalculated, and how far that has got |

**Who pays.** A `cost_daily` row with a `pr_key` belongs to that pull request. Any other row is
split by its task's `cost_allocations`, and is unassigned when there are none. Read it either way,
never both. A conversation given a second task pays for each from the time it was given, even within
one day. If it then returns to the first task, the later work is still charged to the second, because
a link keeps its original time.

**Keeping current.** Triggers in `src/server/cost-summary/schema.ts` add what changed to
`cost_dirty`. They also set the new `usage_ledger.cost_day`, the local day of the charge, so no
ledger writer has to. Within about two seconds the refresher replaces each marked day from its raw
rows, in transactions of about 5 ms. Repeats, late charges and repricing need no special case. Each
commit adds one to `cost_state.generation`, which tells a reader that its cached answer is old.

**Past charges.** The refresher reads charges written before the upgrade in batches. It sets their
day, and fills in the session's last known effort with `effort_source` set to `estimated`. It then
writes `spend_shares`. Cursors commit with each batch, so a restart continues. On one real ledger of
272,000 rows this took 7 seconds.

**Pruning.** The hourly prune goes through `pruneSummarizedUsage`. It finishes waiting work, seals
the days before the cutoff in `cost_state.sealed_before`, and only then deletes their raw rows. A
sealed day is never recalculated. If anything is still waiting, nothing is deleted and the next
sweep tries again. A charge that first arrives, or is corrected, after its day is sealed is not in the
summary, and its raw row goes in the next prune. That takes a report more than 180 days late.

**Exported telemetry.** `cost_prs.exported_at` is set once a pull request's cost has been sent, or
when it settled before collection was on and never will be. It stays empty while collection is off.

**Pull request sizes.** The GitHub Inspector's loop ends each sweep by asking GitHub what up to 20
merged or closed pull requests changed. This runs even when the Inspector is off. A size GitHub has not
given stays `NULL`, which means unknown and not small.

**Speed.** `node --import tsx scripts/bench-cost-summaries.mjs` measures reads over three years of
synthetic data, the refresher and the cost of the triggers. It fails when a budget is missed.

**Reading.** `src/server/cost-summary/query.ts` answers every question about cost, and
`src/shared/cost-query.ts` holds what can be asked and what comes back. SQL finds the rows and
JavaScript groups them, so any one or two dimensions work the same way and no request text ever
reaches SQL. The daemon asks through `CostReader`, which runs the reads in one worker thread on a
read-only connection with a 64 MB cache. The worker also keeps the last
days it read, which makes the next question about a long period about three times faster, and closes
after 30 idle seconds. Answers and kept days are both dropped when `cost_state.generation` changes.

### System notifications

Schema version 193 adds `system_notifications` and its status index (`idx_system_notifications_status`)
to persist daemon-level system alerts across restarts. Rows are uniquely keyed by `(source, dedupe_key)`
with deterministic primary key `${source}:${dedupe_key}` and status in `('open', 'acknowledged', 'resolved')`.
Repeating failures collapse in place by incrementing `occurrence_count` and updating `last_seen_at`;
acknowledging stores `acknowledged_fingerprint` so identical repeats stay quiet while a changed
fingerprint increments `occurrence_revision` and reopens the alert. Resolved rows remain for 30 days
(pruned at startup by `SystemNotificationService.pruneOldResolved`) and a subsequent raise starts a
fresh incident with `occurrence_count = 1`.

`context_json` holds bounded structured metadata (at most 8,192 UTF-8 bytes) so server-side
`buildFixBrief` and `retry` handlers keep full context across restarts. `remediation_task_id` links
an active repo-less troubleshooting chat (`tasks.workspace_kind = 'remediation-workspace'`).

Failures that happen before `openDb()` and `SystemNotificationService` initialize can be recorded via
the pre-DB early-boot handoff (`src/server/system-notifications/boot-handoff.ts`): either the bounded
in-memory queue (`queueBootSystemNotification`, max 32 entries) or the atomic JSON file at
`$MISSION_HOME/diagnostics/boot-notifications.json` (`recordBootSystemNotificationFile`). After the
daemon wins its port and starts the service, `ingestBootHandoff()` drains both paths through `raise()`,
removes the consumed handoff file atomically, and skips malformed entries without interrupting startup.

### Plugins

Schema version 198 adds two tables for [plugins](plugins.md), version 199 a third and version 201 two more. All
are empty after an upgrade. Version 200 adds `last_checked_at`, `check_error` and `commit_oid`, which are null
after one. `src/server/ui-plugins/store.ts` is the only writer of the first two tables, `storage.ts` beside it of
the third, `activity.ts` of the fourth, and `messages.ts` of the fifth.

| Table | Holds |
| --- | --- |
| `ui_plugins` | One row per plugin: `id` (16 random hex characters, never reused), `source_key`, `source_json`, `enabled`, times, and for a plugin from Git `last_checked_at` and `check_error` (why the last check failed, or null) |
| `ui_plugin_versions` | One row per kept copy: `plugin_id`, `status`, `fingerprint`, `manifest_json` (`plugin.json` as written), `files_json` (every path with its size and SHA-256), `added_at`, `approved_at` and `commit_oid` (the Git commit it was read from, which approves nothing) |
| `ui_plugin_storage` | What a plugin's page keeps for itself: `plugin_id`, `key` and `value`, as text, up to 1 MB a plugin |
| `ui_plugin_activity` | One row per change a plugin asked for: `plugin_id` and `request_id` (unique together), `operation`, `target` (its name then), `state`, `result` (the reply a repeat gets) and `at`. Written before the change is made, and never with a message's text. The newest 500 per plugin are kept |
| `ui_plugin_messages` | Ties a message a plugin sent to its turn in the conversation, as `session_delegated_turns` does for a session: the conversation, a fingerprint of the text, the plugin's id and name then, and the turn once it is seen. Not tied to `ui_plugins`, so an old conversation keeps the name |

Version 201 also adds `via_plugin` to `reviews` and `pending_turns`: the id and name, as JSON, of the plugin an
answer or a queued message came through. It is null for everything else, and `reviews.resolved_by` stays `human`.

`source_key` is unique and says what counts as the same plugin: `folder:<real path>`,
`github:<repository number>:<folder in it>`, or `git:<address>#<folder in it>` for any other host. `source_json`
never holds a sign-in. The list of changed files is worked out from the two `files_json` when it is shown, and is
not stored.

`status` is `waiting`, `current` or `previous`. The primary key `(plugin_id, status)` allows one of each per
plugin, and a check keeps `approved_at` empty exactly while a version waits. Deleting a plugin deletes its
versions, what it kept and its activity. Names on messages and answers stay.

The files are at `$MISSION_HOME/plugins/<fingerprint>/`. A copy that no version names is deleted after the next
change, and when the daemon starts with the `plugins` flag on. Neither the tables nor the copies are in settings
backups, so approving a plugin on one computer does not approve it on another. A full-database recovery point
holds the tables and not the copies: a plugin whose copy is missing does not run until you add it again.
