# Storage ledger: keep the state directory's size current without walking it

Plan for [issue #1869](https://github.com/teamupstart/mission-control/issues/1869), "Storage total needs a full-disk walk to stay current".

Status: the operator's choices from the first review (2026-11-30) are recorded in [Decisions](#decisions) and applied throughout. The work is split into three phases; `phased-plan.md` beside this file is the implementation index.

## Summary

Settings > Storage learns the state directory's size one way today: a `du` walk over every file in it. On the issue's machine that is 155 seconds of disk load for 269 GiB at normal priority, or 10.3 minutes at the background priority it runs at since #1870, and the total is only as fresh as the last walk.

This plan replaces "walk to know" with a **ledger**: one remembered size per directory the walk already lists (a pool slot, a task worktree, the backup folder, each other top-level entry), saved in SQLite. The total, the categories, the per-pool and per-slot figures are sums over that ledger. Three cheap inputs keep it current, and the full walk becomes an occasional check on the ledger instead of the only source of truth:

1. **Bookkeeping.** The daemon already performs every slot, worktree and backup change. Each of those paths tells the ledger which directory changed. A removal subtracts a remembered number and reads nothing from disk. A create, reset or release sizes that one directory.
2. **A change signal.** A worker thread subscribes to macOS file-change events for the state directory. The events themselves cost no disk reads. They say which directories were written to, so between reconciles the daemon does not re-size a directory nothing touched, apart from one walk of each leased checkout and top-level directory each time the watcher becomes live. The worker also reads the size of each file an event names, so a large write is noticed as it happens, however quiet it is.
3. **Small, paced walks.** A directory that changed is re-sized alone, at background priority, one at a time. The only walk at normal priority is the retry of a deadline walk that could not finish in 5 minutes. One pool slot is about 72,000 files and 0.3 to 2.8 seconds, against millions of files and minutes for the whole tree.

The full walk stays as the **reconcile**: it compares every ledger entry to what `du` finds, records the difference (the drift) where an operator or agent can read it, and corrects the ledger. Once recorded drift shows the ledger is accurate, the reconcile backs off from every 6 hours toward once a day, which is where the disk saving comes from.

## What is true today

Checked against `main` at `d19b61723`, which includes the interim mitigation, pull request #1870, and #1898, which removed dependency seeding from pool claims.

- `StorageUsageMonitor` in `src/server/storage-usage.ts` runs `du -k -x -d 3` over the state directory and keeps only the last result in memory. Nothing is saved, so every daemon restart forgets the total and walks again two minutes later.
- The depth-3 listing already yields one size per unit this plan tracks: top-level entries, `worktree-pools/<pool>`, `worktree-pools/<pool>/<ordinal>`, `worktrees/<id>` and `check-worktrees/<id>`. The reconcile needs no new walk shape.
- Two special cases already patch the walk's staleness, and both generalize into the ledger: `forgetRemovedSlots` drops slots that are gone from disk, and `withLiveBackups` in `src/server/storage-health.ts` moves the backups category by what the kept copies changed.
- `forgetRemovedSlots` runs only after operator actions on the Worktrees page (`notifyChanged` in `WorktreeOperationsService`). Slot releases by tasks and checks, maintenance reconciliation and new slots do not reach it. `WorktreeManager.publish()` is the one choke point after every slot transition, but it carries no slot id or path.
- A slot is `worktree-pools/<pool>/<ordinal>/<repository>`. A pool also holds a marker file, and may hold a `.seed-staging/` directory left by a daemon from before #1898, which pool maintenance removes. Slot state lives in the `worktree_slots` table (`provisioning`, `available`, `leased`, `returning`, `pruning`, `quarantined`).
- Pool slots are no longer seeded from a sibling slot: #1898 removed that. Slots created before it still share cloned files with their siblings, which `du` counts in full. The issue's note that a separate volume would break seeding no longer applies; see [Alternatives](#alternatives-considered).
- The updater's directories (`app-src`, `update-runtimes`, `update-downloads`, `install-attempts`) are written by the Electron main process, the detached update helper and install scripts. The daemon receives no signal when a download or install finishes.
- Every create and delete under `backups/database` goes through `DatabaseBackupService`, which notifies on capture and prune. The pre-migration capture and the startup removal of leftover temporaries do not notify.
- Telemetry is opt-in (`getTelemetryConfig().enabled`). A drift record that must always be readable cannot live only in `telemetry_journal`.
- Walks are not logged and leave no record, which is why the issue could not show whether an earlier walk overlapped the daemon stall.
- #1870 is merged. The walk runs two minutes after the daemon starts and every six hours, at background priority (`taskpolicy -c background` or `ionice -c 3`), and is never triggered by lost free space or by age. At that priority a walk that took 2.6 minutes took 10.3 on a loaded machine, so it now has an hour before it is stopped. This plan builds on its `throttledDuCommand`. The issue speaks of a 2-hour reconcile; six hours is what shipped, and what the operator chose as this plan's starting interval.

## Measurements behind the design

Taken on one operator machine on 2026-11-30 (macOS 26.6.2, APFS, Node 26.7.0). The spike scripts were scratch files and are not part of the change.

| Question | Result |
| --- | --- |
| What does sizing one pool slot cost? | A `mission-control` slot: 72,265 entries, 3.13 GiB. `du -sk` took 2.78 s under `taskpolicy -c background` on first read and 0.30 s with metadata cached. A docs-only task worktree (6,048 entries) took 0.06 s. |
| Does a recursive watch need a walk to set up? | No. `fs.watch(stateDir, { recursive: true })` on the real state directory (5 pools, 37 slots, 48 worktrees) returned in 0.32 ms. On macOS it is one FSEvents stream for the path, not a watch per directory. |
| Can events be mapped to the directory that changed, off the main thread? | Yes. A worker thread received 20,202 events for 20,001 files written in 1.4 s and attributed every one to the right slot. A 20-second sample of the live state directory saw 358 events, all inside the one slot an agent was working in. |
| How far does `du` overstate clones? | Summing each file's clone-private bytes (`ATTR_CMNEXT_PRIVATESIZE`) for two slots: 3.15 GiB allocated against 2.76 GiB private, and 3.06 GiB against 2.30 GiB. Between 12% and 25% of those slots is shared with a sibling and counted again by `du`. Both were seeded before #1898 removed seeding, so new slots do not gain this overlap. |
| Can APFS report a directory's size without a walk? | Not through a supported interface. `dirstat_np` with `DIRSTAT_FAST_ONLY` returned `ENOTSUP` for an ordinary directory, and the control that enables maintained directory sizes is not in the public macOS SDK. |

## Design

### Units and the ledger

A **unit** is a directory or file whose size the ledger remembers. Units partition the state directory, so the total is their sum plus the root directory's own blocks.

| Unit | Key | Kept current by | Disk cost |
| --- | --- | --- | --- |
| Pool slot | `worktree-pools/<pool>/<ordinal>` | Lifecycle hook on provision, release and removal; paced re-size while written to | One unit walk per transition |
| A `.seed-staging` directory left by an older daemon | `worktree-pools/<pool>/.seed-staging` | Sized like any other unit; forgotten once pool maintenance removes it | Usually none |
| Container remainders: the directory blocks of the root, and the directory blocks and loose files of `worktree-pools`, each pool, `worktrees`, `check-worktrees` and `backups` | the container's own relative path | Set by the reconcile: for the root, its own directory blocks; for the others, the container's walked size minus the units inside it. A container other than the root is also re-read on its own, as its blocks plus the regular files directly inside it, when an event names such a file or the minute check finds its modification time moved | One `readdir`, and one `lstat` per loose file |
| Task worktree | `worktrees/<id>` | Lifecycle hook on provision and teardown; paced re-size while written to | One unit walk |
| Check worktree | `check-worktrees/<attempt>` | Lifecycle hook on acquire and removal; paced re-size while written to | One unit walk |
| Database backups | `backups/database` | `DatabaseBackupService.onChange`, plus one sum at startup | Tens of `lstat` calls |
| Live database | `harness.db`, `-wal`, `-shm` | The minute check below | Three `lstat` calls a minute |
| Every other top-level directory, and each other directory inside `backups/` | its relative path | A change event, or a modification time the minute check finds newer than the entry; then a paced re-size | One unit walk when it changed |
| Top-level files | its name | One `lstat` each when a reconcile is adopted, in the minute check, and at once on a change event | One `lstat` |

The minute check is the existing minute-by-minute volume check, which with the flag on also reads one `lstat` for each top-level entry, each pool directory, and each directory inside `backups/` other than `database`, on every platform. Each entry holds `bytes`, `measuredAt`, `source` (`reconcile`, `unit-walk`, `bookkeeping`), the duration of its last walk and its current re-size interval. Bytes stay on the basis `du` uses (allocated blocks), so a ledger entry and a reconcile figure for the same unit are directly comparable, apart from files hard-linked between units (see Limits).

A new module with no I/O, `src/server/storage-ledger.ts`, owns the entries and folds them into the `StorageMeasurement` shape the rest of the daemon already consumes: total, categories from `STORAGE_CATEGORIES`, pools, and `slotBytes`. `StorageUsageMonitor` keeps its public surface (`usage()`, `measurement()`, `slotBytes(path)`, `measure()`, `checkVolume()`), so `StorageHealthService`, `idleCacheSelection` and the routes change little.

### Input 1: bookkeeping from the daemon's own work

One narrow interface is injected wherever the daemon changes a tree:

```ts
interface StorageUnitSink {
  touched(path: string, reason: "created" | "reset" | "released" | "removed"): void;
}
```

It maps the path to a unit key by comparing strings against the root as configured and as resolved once at startup, never throws into its caller, and does no I/O. `removed` deletes the entry. The other reasons queue that unit for one walk, ahead of any change-driven walk.

| Owner | Attach points |
| --- | --- |
| `WorktreeManager` (`src/server/worktrees/manager.ts`) | End of `acquire` (new or reused slot, after setup and dependency claim); `releaseLocked` after `completeRelease`; wherever a slot's row is deleted through `removePruned` (`removeSlotWithPolicy`, `removeOrphanLocked` and pool reconciliation) |
| Task worktrees (`src/server/dispatcher.ts`) | `provisionWorktree`, `teardownOneWorktree`; `removeOrphanedTaskCheckout` in `src/server/worktrees/orphaned-task-checkout.ts` |
| Check worktrees (`src/server/workflows/check-lease.ts`) | `GitCheckTreeProvider.acquire` and its removal path |
| Backups | The existing `databaseBackups.onChange` sums `backups/database` and sets that unit. With the flag on, this replaces the baseline arithmetic in `withLiveBackups` and the `SETTLED_AT_FINISH` re-sum; the flag-off path keeps both until the flag is retired |

A released slot is sized right after its reset. An idle slot is not written to again until its next lease, so that figure stays exact for as long as the slot is idle. That is what keeps the idle-cache budget's per-slot sizes current without a walk, and it makes "not measured yet" slots rare: a new slot is sized within about a minute of being provisioned.

### Input 2: a change signal that reads only what changed

A new worker, `src/server/storage-watch-worker.mjs`, follows the pattern of `loop-watchdog-worker.mjs` and `transcript-boundary-worker.mjs`. It calls `fs.watch(root, { recursive: true })` on the resolved state directory, maps each event's relative path to a unit key by its leading path segments, and counts events per unit. Every five seconds, only if something changed, it posts one message to the daemon: the units touched, their event counts, their estimated growth and whether they are in a burst. The daemon's event loop never sees individual file events.

The growth estimate is what lets a unit that had backed off be sized promptly. When it posts, the worker reads one `lstat` for each file named by an event in that period, and works out the net change: how far each file's allocated size rose since the worker last saw it, less how far it fell, with a deleted file falling by all it had. A file the worker has not seen has no baseline, since it may be new or may have been rewritten at the same size. Its size is reported separately: it can bring a unit forward for a walk, but it is never added to a figure. A path that was deleted before the worker ever read it has no baseline either. Either one marks the unit as unbased, which means its net change is not known. A unit with 1,000 or more events since its last walk started is in a burst: the worker stops reading sizes for it, because that many changes call for a walk anyway, and forgets the sizes it had for that unit, so a size it stopped tracking is never compared later. An event can also name a directory that arrived whole, by one rename, whose files raise no events of their own. For a directory it has not seen, the worker reads one `readdir` a posting period later, when events for anything written into it have arrived. If the directory then holds an entry that no event named, the worker reports the unit as unsized, which brings it forward exactly as a burst does. So the worker makes at most 1,000 `lstat` and `readdir` calls per unit between walks, all on files and directories that were just written.

The daemon marks those units dirty. It does not walk them on the spot; the pacing rules below decide when. Events for top-level files lead to one `lstat`. Events for the live database files are ignored, because those are already read every minute. An event that names a regular file directly inside a container is reported against that container, whose remainder the daemon then re-reads without a walk. A walk clears a unit's counts only up to the moment the walk started, so writes made while it ran keep the unit dirty. And whenever the watcher becomes live, at startup, when the flag turns on or after the worker restarts, the daemon treats every leased unit and every top-level directory that is not a container as unsized once, because writes made while nothing was listening raised no events.

Platform behavior:

- **macOS** (the supported platform): one FSEvents stream, no setup walk, no per-directory watch.
- **Linux and anywhere the watch cannot start:** Node builds a recursive watch there by walking the tree and adding one inotify watch per directory, which is the cost this plan exists to avoid. No watcher runs unless `MISSION_STORAGE_WATCH=on` forces it. Leased slots and worktrees are treated as always dirty and re-sized on the fallback rotation below. Other top-level entries are covered by the minute check alone.
- The watcher's state is part of the usage the dashboard and the reconcile record show: `live`; `unavailable` when it is wanted but not running (a platform it is not started on, a failed start, a crash); `off` when the flag is off or `MISSION_STORAGE_WATCH=off`.

Node reports an event type and a path, not the kernel's "events were dropped, rescan" flag. A dropped event is therefore invisible until the reconcile, which is why the reconcile stays and why its drift is recorded.

### Input 3: small, paced unit walks

A unit walk is `du -sk -x <unit>` through the same background-priority launcher the full walk uses; the one exception is the retry of a deadline walk in the table below, which runs at normal priority. The queue runs one walk at a time. Unit walks keep running while a reconcile is in progress, because the reconcile's rule for units touched during the walk keeps their result. Below, a leased unit is a slot that is leased or being provisioned, the checkout of a live session, or a live check worktree.

| Rule | Value | Why |
| --- | --- | --- |
| Global pacing | The queue keeps one time before which no change-driven walk may start. Each walk that finishes, of any kind, moves it to the later of its current value and that walk's end plus 9 × its duration (at least 1 s), so a quick lifecycle walk never shortens the rest a slow walk earned. Waiting change-driven walks run units in a burst first, then units holding an unsized tree, then the largest estimated growth, then the longest wait | Change-driven walks take at most 10% of wall time, and they slow down by themselves when the disk is slow |
| Lifecycle walks | Jump the queue; wait at most 10 s after the previous walk | A created, reset or released slot shows within about a minute. These walks are outside the 10% bound; only the daemon's own lifecycle operations produce them |
| When a dirty unit is due | After 30 s with no new events, or 2 min after it first became dirty, whichever comes first, and not before its interval has passed since its last walk. An interval at the 2-minute minimum does not hold back the 30-second case | An install that ends within two minutes is sized once, when it ends. A longer one is sized every 2 minutes while it runs and again once it has been quiet for 30 seconds |
| Per-unit interval | The least time between two change-driven walks of one unit, except as the row above says for the 2-minute minimum. Starts at 2 min. A walk that moves the unit by less than 16 MiB and less than 1% doubles it, up to 60 min. A larger move resets it to 2 min. So does a burst, an unsized tree, or estimated growth of at least 16 MiB or 1% of the unit, as soon as the worker reports it and without waiting for a walk | A session that edits source but installs nothing stops being walked. A unit that starts growing again is due at its next quiet moment, however far it had backed off |
| Near a storage threshold | While a limit is set and the estimated total is within the larger of 1 GiB and 2% of the limit of its next threshold, dirty units do not back off past 4 min. The estimated total is the running total plus the growth the worker has estimated for every dirty unit; where no watcher runs it is the running total | The limit warning arrives within minutes when it is close, however quietly the growth happens, and many small growths cannot add up past a threshold unseen |
| Crossing a storage threshold (watcher live) | While a limit is set, a dirty unit that is in a burst or holds an unsized tree is walked as a deadline walk once it is due. Once the estimated total has reached its next threshold, every dirty unit with estimated growth has its interval reset to 2 min and is walked as a deadline walk when due. Deadline walks go before every other walk, with no rest between them, largest estimated growth first, a burst or unsized unit counting as the largest. A change-driven walk in progress is stopped and re-queued when one arrives, once: a walk that was stopped before is left to finish. A deadline walk that reaches the 5-minute limit is run once more at normal priority | The warning follows the write that crosses a threshold, from any distance and whatever the unit's interval had been: about a minute after the writes stop, and within about 3 minutes while they continue. A deadline walk waits only for the deadline walks ahead of it and for one walk already running that it does not stop (a lifecycle walk, a deadline walk, or a change-driven walk stopped once before), so those times stretch by the duration of those walks, about 30 seconds for ten units at 3 s each, and never past the three-minute rule in the next row. These walks are outside the 10% bound; the due rule above limits them to one per unit each time its writes pause, or one every 2 minutes while they continue, plus one per unit each time the watcher becomes live |
| A deadline walk that is late (watcher live) | The three-minute rule. While a limit is set, a clock starts for a unit at the worker's report that first makes it a deadline candidate. It stops when a walk of the unit that started after that report sizes it in full, when a full reconcile that started after that report adopts it, or when the unit is removed. A walk that could read the unit only in part does not stop it; whatever that walk added to the entry is taken off the growth still owed. If three minutes pass first, the warning stops waiting for the walk. If every change in the unit was a rise or a fall in a file whose earlier size the worker knew, the net of them, deletions included, is added to the entry, less anything a partial walk already added. Otherwise nothing is added: a unit in a burst, holding an unsized tree, or changed in a file or a deleted path the worker had never seen is counted as unconfirmed, which raises the storage-limit warning in a "may be over" form until the unit is sized. The unit's deadline walk stays queued. The mark the daemon makes when the watcher becomes live starts no clock, because a write made while nothing was listening falls under the relaxed deadline for the no-watcher case | With the watcher live a storage-limit warning, firm or in its "may be over" form, starts no later than about 3 minutes after the write that crossed the threshold, however busy the queue is, whatever walk is running, however long a walk takes, and even if the walk fails. Only a net change measured against known earlier sizes is ever added to a figure, so neither a large file rewritten at the same size nor build outputs deleted and written again can raise a firm warning |
| Fallback rotation (no watcher) | Leased units follow the same doubling with a 15 min cap, and the near-threshold rule above | Without events there is no burst or growth signal, so the cap is lower. By the operator's decision the warning deadline is relaxed on this rotation and it is not tightened further while a limit is set |
| Missing or unreadable unit | A queued unit whose path no longer exists is forgotten: its walk returns that it is gone. A unit that exists but cannot be read keeps its last known size; one that can be read only in part is raised to the partial figure if that is higher, and otherwise keeps its size. A unit walk that reaches 5 minutes is stopped and counts as unreadable. The backup folder's sum, a container's shallow read and the minute check follow the same rule: a path that is gone has its entry removed, and any other read error keeps the entry | Removals the hooks missed still show at once, and a read failure never lowers the total or ends a standing warning |

What a person sees, by cause:

| Change | Shown within |
| --- | --- |
| Slot or worktree created, reset, released or removed; backup captured or pruned | About a minute, no walk beyond that one unit |
| Update downloaded or installed (macOS, watcher live) | About a minute after the writes stop, whatever the directory's interval had been |
| An agent's install or build inside a checkout | About a minute after the burst ends: 30 seconds of quiet, then its turn in the queue |
| A large write with few file events, such as one downloaded file (watcher live) | About a minute after the writes stop; within about 3 minutes while they continue |
| A tree moved into a unit by one rename (watcher live) | About a minute after the move |
| Growth under 16 MiB and under 1% of the unit, far from any threshold | The unit's current interval, at most 60 minutes |
| Growth that crosses a storage threshold | Watcher live: warned about a minute after the writes stop with an idle queue, and in every case no later than about 3 minutes after the write that crossed the threshold: from a walk, from the worker's estimate, or in a "may be over" form when a changed folder could not be measured in time. No watcher, relaxed by the operator's decision: for a leased unit, at its next rotation walk, which is about 16 minutes plus any wait in the queue, or about 5 once the total is already near the threshold; for another top-level directory, once its own modification time moves, and otherwise at the reconcile |
| Any growth inside a leased unit where no watcher runs | About 16 minutes, plus any wait in the queue |
| Growth inside another top-level directory where no watcher runs | On the directory's interval once its own modification time moves; changes deeper inside it wait for the reconcile |
| Slow growth near a storage threshold | About 4 to 5 minutes |
| Anything every cheap path missed | The next reconcile |

Every time above that ends in a unit walk assumes an idle queue, because one unit walk runs at a time. A change-driven walk waits ten times the duration of each walk ahead of it, so ten 3-second walks ahead add about 5 minutes; a unit that was just brought forward goes ahead of units that were not. A deadline walk waits only the duration of the deadline walks ahead of it and of one walk already running that it does not stop: a lifecycle walk, a deadline walk, or a change-driven walk stopped once before.

### The reconcile: a check on the ledger

The reconcile is the full walk as #1870 left it. What changes is what happens when it finishes:

1. For each unit the walk listed, compare its figure with the ledger's. The difference is that unit's drift. A unit the ledger holds and a complete walk no longer finds is compared with zero, so a deletion nothing reported counts as drift too.
2. Adopt the walk's figure, except for a kept unit, which holds its ledger state and contributes no drift. Top-level files are kept units in every reconcile: `du` lists only directories, so their sizes come from one `lstat` each when the walk finishes, and any gap between that sum and what the walk counted for them, such as a WAL that grew after the walk passed it, goes into the recorded difference instead of hiding in the root's remainder, which is the root directory's own blocks. Adopting a unit also tells the watch worker that everything it counted for that unit before the walk started is now measured. A unit is kept when a hook or a unit walk touched it after the walk started, so a slow walk does not overwrite newer knowledge with older; and, from a partial walk, when the walk did not list it or its error output names it and its walked figure is lower than its entry, so a read failure cannot lower the total. After adoption the running total therefore equals the walk's total when no kept unit differs from what the walk counted for it. Otherwise it equals the walk's total with each kept unit's walked figure replaced by its ledger value, and the record stores that difference so the two totals can always be reconciled.
3. Forget ledger units the walk did not find, unless the walk was partial or the unit is kept. Add units the ledger did not know.
4. Write one row to a new `storage_reconciles` table, bounded to the last 200: start, finish, duration, what triggered it, walked total, ledger total before, signed and absolute drift, drift by category, the five units that drifted most, how many units were adopted or kept and by how many bytes the kept units make the adopted total differ from the walked total, the number and total duration of unit walks since the previous reconcile and how many of them failed or were partial, the watcher state, and whether the walk was partial.
5. Log one `daemon.log` line when the walk starts and one when it finishes, with the same figures. This closes the gap the issue names: walks are currently invisible.
6. When telemetry is enabled, capture a `mission.storage.reconciled` event carrying only bounded numbers and enums (duration, drift in basis points, unit counts, unit-walk time, watcher state, trigger, outcome, interval). No paths.

The latest row rides in `GET /api/storage` as `usage.reconcile`. `GET /api/storage/reconciles` returns the stored history for an operator or an agent quantifying the gap.

**Cadence.** The reconcile exists to bound drift, so its interval follows measured drift:

- It starts at 6 hours, today's interval.
- After a reconcile whose absolute drift is under 1 GiB and under 1% of the total, with the watcher live for the whole period and a complete walk, the interval doubles: 12, then 24 hours.
- Larger drift, a partial walk or a watcher outage returns it to 6 hours.
- A daemon restart returns it to 6 hours measured from the last reconcile, because events were missed while it was down.
- Without a live watcher it never backs off.
- **Measure again** in Settings > Storage still runs one on request.

### Restart

The ledger and the last reconcile's start time are read from SQLite when the monitor is constructed, so `GET /api/storage` and the first `storage_health` event carry the persisted total at once, with the time it was last updated. The next reconcile is due at the later of "last reconcile + 6 hours" and "startup + 2 minutes". That is the schedule for a seeded ledger, one a reconcile has been adopted into. Until a walk record says that has happened, as when the flag is first turned on after walks made in walk-only mode, the ledger is unseeded: its first walk is due 2 minutes after startup, or 2 minutes after the flag turns on, whatever sizes the cheaper inputs have already written. A restart 20 minutes after a reconcile therefore starts no walk for another 5 hours 40 minutes, where today every restart walks after two minutes.

Startup also does three cheap things: lists the pool, worktree and check-worktree roots (one `readdir` per pool plus two) to forget units removed while the daemon was down and queue, as change-driven walks, ones it has never seen; sums the backup folder once, which covers the pre-migration capture that does not notify; and marks units leased at startup dirty. When the watcher becomes live, each leased unit and each top-level directory that is not a container is also walked once; idle slots and retained worktrees, which hold most of the state directory, are not. A walk that was still pending for an idle unit when the daemon stopped is not replayed; that unit keeps its saved size until the reconcile.

### Persistence without adding disk pressure

Two tables, created in `createSchemaObjects` and `migrate()` in `src/server/db.ts` with a schema version bump and an upgrade test seeded from an older database:

- `storage_units(key PRIMARY KEY, bytes, measured_at, source, walk_ms, interval_ms)`, a few hundred rows.
- `storage_reconciles`, as described above.

The issue's stall was the daemon's synchronous SQLite reads waiting on a saturated disk, so the ledger writes little and rarely: changed rows only, in one transaction, at most every 30 seconds, plus once when a reconcile is adopted and once at shutdown. A crash loses at most 30 seconds of unit updates, which the next unit walk or reconcile restores. Every ledger operation on the main thread is a map update; no ledger code reads the file tree synchronously except the existing sum of the flat backup folder and the existing `realpath` fallback in `slotBytes`.

### Storage warnings and the idle-cache budget

`StorageHealthService.recompute()` already runs on every `onChange` from the monitor. Ledger changes call it, coalesced to at most once every five seconds, so the storage-limit condition is judged against the running total instead of the last walk.

A total that updates every few minutes can hover around a threshold, and today each crossing ends one warning occurrence and starts another, which would repeat the desktop notification. A storage-limit occurrence will end only after the total has stayed below the warning point for five minutes. Starting one stays immediate, and the low-free-space warning is unchanged.

`slotBytes(path)` reads the ledger. `IdleCachePlan.sizesMeasuredAt` becomes the oldest measurement among the idle slots in the plan, so the page's "sizes measured" age stays a conservative statement.

### Wire contract and dashboard

`StorageUsageSchema` in `src/shared/storage-health.ts` gains optional fields, so an older snapshot still parses:

- `updatedAt`: when a ledger entry last changed or a reconcile last confirmed the total. While `restored` is true it stays at the value loaded from SQLite, the later of the newest saved entry and the newest reconcile, so the "As of" age is the age of the saved figures.
- `tracking`: `{ mode: "walk-only" | "ledger", watcher: "live" | "unavailable" | "off", pendingUnits, unconfirmedUnits, restored }`. `unconfirmedUnits` counts the units the three-minute rule could not size in time. `restored` is true from startup, when the total shown was loaded from SQLite, until the first reconcile is adopted or the first unit walk finishes.
- `reconcile`: the latest reconcile summary (start, finish, duration, trigger, outcome, signed and absolute drift, and when the next one is due, which is null with the flag off), or null.

`measuredAt`, `durationMs`, `measuring` and `startedAt` keep their meaning: the last full walk. `mergeStorageHealth` in `src/web/useStorage.ts` orders answers by `startedAt`, then by whether the walk has ended, then by `measuredAt`; it gains `updatedAt` as the last tie-break, so a ledger update between walks is not replaced by an older answer.

In `src/web/components/StorageSettingsPanel.tsx` the measure line changes from "Measured 3 hours ago, in 155s." to wording of this shape:

- Normal: "Updated 40 seconds ago. Last checked against a full walk 1 hour ago: matched within 0.2%." When that walk has no drift figures (it was the first, or ran with the flag off), the sentence ends at "1 hour ago."
- Units queued: "Updated 2 minutes ago. Re-measuring 3 checkouts."
- After a restart: "As of 3 hours ago, from before the daemon restarted. Next full check in 20 minutes."
- Watcher `unavailable`: "File-change tracking is unavailable on this system, so sizes inside running checkouts refresh on a timer."

The storage-limit problem in the Problems list also gains a second message, shown while `unconfirmedUnits` is above zero and a limit is set: "Mission Control may be over your 100 GiB limit: 2 folders that changed could not be measured yet."

The button stays **Measure again**, with a tooltip saying sizes stay current without it. The Pool caches tab's "not measured yet" note keeps working and appears far less often.

### Feature flag

The whole behavior lands behind a preview flag, `storage-ledger` ("Live storage totals"), declared in `src/shared/feature-flag-registry.ts` and read live on the server.

- **Off:** today's behavior. No ledger, no worker, no unit walks; the walk is the only source, runs two minutes after start and every 6 hours, and `tracking.mode` reads `walk-only`. The `daemon.log` lines, the `storage_reconciles` row (with no drift figures) and, when telemetry is enabled, the telemetry event are written either way, because walk visibility is a fix, not a feature.
- **On:** the ledger is filled from the last walk if there is one, the worker starts, and totals come from the ledger. The first reconcile follows the unseeded rule under Restart.
- Turning it off stops the worker and the queue and returns to showing the last walk.

Sessions can read the flag but not change it, because it changes background disk activity on the operator's machine. It follows the stages in `docs/feature-flags.md`: preview, then default-on in its own pull request, then retirement. The pacing values in this plan are constants, not settings. Two environment overrides exist for tests and diagnosis, documented in `docs/configuration.md`: `MISSION_STORAGE_PACE_DIVISOR` divides the unit-walk rests, intervals and caps, the dirty rules' durations, the three-minute rule's clock, the rotation's one-minute tick and the five-minute end rule (not the reconcile interval), and `MISSION_STORAGE_WATCH` is `auto` (the default: the watcher runs on macOS only), `on` or `off`.

### Flow

```mermaid
flowchart LR
  subgraph cheap["Cheap inputs, no tree walk"]
    H["Lifecycle hooks: slots, worktrees, checks, backups"]
    W["Watch worker: FSEvents, counts and growth per unit every 5 s"]
    S["Minute check: statfs, one lstat per top-level entry"]
  end
  Q["Unit walk queue: one unit at a time, background priority, paced"]
  L["Ledger: one size per unit, saved in SQLite"]
  R["Reconcile: full du walk, 6 h backing off to 24 h"]
  D[("storage_units and storage_reconciles")]
  HS["StorageHealthService: total, categories, limit warning"]
  IC["Idle-cache budget: per-slot sizes"]
  UI["Settings > Storage"]
  H -- "removed: subtract" --> L
  H -- "created, reset, released" --> Q
  W -- "dirty units" --> Q
  S --> L
  Q -- "one unit's size" --> L
  R -- "adopt, record drift" --> L
  L <--> D
  L --> HS --> UI
  L --> IC
```

Before this plan there is one arrow: the full walk into an in-memory measurement.

## Expected disk cost

Estimates, not measurements. They use the issue's machine (one full walk = 2.6 min at normal priority, 10.3 min at background priority) and assume 10 sessions active for 8 hours, about 3 unit walks per session-hour once intervals have backed off, and a unit walk costing 1 to 3 s. The reconcile record makes the real figures readable after the change ships.

| Regime | Full walks a day | Unit walks a day | Disk time a day | Total is stale by up to |
| --- | --- | --- | --- | --- |
| Before #1870, no storage limit | 4, plus one per restart | 0 | About 10 min, normal priority | 6 hours |
| Before #1870, limit set and free space falling | Up to 96 | 0 | Up to 4.1 hours, normal priority | 15 minutes |
| Today, after #1870 | 4, plus one per restart | 0 | About 41 min, background priority | 6 hours |
| This plan, reconcile at 6 hours | 4 | About 240 | About 45 to 53 min, background priority | Minutes |
| This plan, reconcile backed off to 24 hours | 1 | About 240 | About 14 to 22 min, background priority | Minutes |

Background-priority minutes are time spent yielding the disk to everything else, so they are not as heavy as the same minutes at normal priority. Two things the table makes plain. Unit walks are extra work compared with today, so while the reconcile sits at 6 hours this plan buys freshness, not less disk use. The disk saving comes from letting recorded drift lengthen the reconcile interval, and from restarts no longer starting a walk. And where the old growth trigger cost a whole walk per false alarm, a false alarm here costs one unit.

One cost sits outside that table. The growth estimate adds at most 1,000 `lstat` and `readdir` calls per unit between walks, on files and directories that were just written.

## Decisions

Submitted by the operator on 2026-11-30 in the plan's first review. Each is applied in the design above.

| Decision | Adopted | Not taken |
| --- | --- | --- |
| How the daemon learns that a checkout changed | FSEvents through `fs.watch` in a worker thread, with the leased-unit rotation as the fallback | Rotation with no watcher; a native FSEvents function in the `state-lock` addon |
| Which bytes the total reports | Allocated bytes, as `du` counts them, with a follow-up issue for a clone-aware figure | Clone-private bytes per unit inside this plan |
| How often the full reconcile runs | Start at 6 hours and back off to 24 hours while recorded drift stays small | A fixed interval |
| The warning deadline where no watcher runs | Relaxed: the 15-minute rotation stays as it is, and the warning may come later there | Re-sizing every leased unit and top-level directory every 4 minutes while a limit is set |
| What happens after this plan | Create the phased implementation plan and schedule its tasks | Stop after this plan |

On the reconcile, the review offered a 2-hour start. The operator's note: "this has already been pushed back to 6 hours, so lets start at 6 hours." The start, the reset value and the restart rule are therefore 6 hours everywhere in this plan.

The fourth row was decided on 2026-11-30 in the first Plan Validation repair round. Review had shown that a unit which had backed off could delay an updater download or a threshold-crossing write by up to an hour. The growth estimate and the threshold rule close that gap wherever the watcher is live. Where no watcher runs (Linux, or macOS while the watcher is down or switched off), the operator was offered a 4-minute rotation over leased units and top-level directories that would have held the issue's "within a few minutes" there too, and chose the other option. Its label read "Relax it there: keep the 15-minute rotation and accept a later warning without a watcher", and its stated consequence read "The warning can be up to about 16 minutes late for checkouts and wait for the reconcile for other folders". That is the operator's explicit change to the issue's warning outcome, for those cases only. Separately, as a limit of this plan and not part of that choice: an update download, which only the macOS desktop app produces, is promised within a minute only while the watcher is live.

Why the follow-up on bytes is a separate issue: no cheap exact figure exists for what the state directory really costs the volume. A file's private size leaves out blocks two slots share with each other, so the sum of private sizes is a floor and the allocated sum is a ceiling. Keeping one basis for the ledger and the reconcile is what makes drift meaningful.

## Implementation sequence

Three phases, each one pull request that leaves `main` working with the flag off. Each phase depends on the one before it. The prerequisite, #1870, is merged. `phased-plan.md` holds the sizing, the cross-phase contracts and the dependency graph; each phase file is the implementation guide for its pull request.

1. **Ledger foundation** (`phase-1-ledger-foundation.md`). `storage-ledger.ts`; the two tables and their migration; with the flag on, `StorageUsageMonitor` seeds the ledger from each walk, folds totals from it and loads it at startup; reconcile adoption with drift; the `storage_reconciles` row and `daemon.log` lines for every walk; the persisted reconcile schedule; `GET /api/storage/reconciles`; the `storage-ledger` flag; `updatedAt`, `tracking` and `reconcile` on the wire, with `slotBytes` answered from the ledger; the measure line's "Updated", "As of" and last-check wording. After this phase a restart shows the saved total at once and does not walk early.
2. **Bookkeeping, unit walks and the leased rotation** (`phase-2-bookkeeping-and-unit-walks.md`). `StorageUnitSink` and its attach points; the paced queue with lifecycle priority; the rotation over leased units with the per-unit interval and the near-threshold rule; the backups unit, the database files, the minute check of other top-level entries and the startup listing; the limit warning judged on the running total with its five-minute end rule; per-slot sizes kept current for the idle-cache budget, with `sizesMeasuredAt` taken from them; the "Re-measuring" wording, the button's tooltip and the Pool caches age. After this phase lifecycle changes show within about a minute and agent growth shows on the rotation, on every platform.
3. **Change signal, reconcile back-off and telemetry** (`phase-3-change-signal-and-back-off.md`). The watch worker and its build entry; the growth estimate from the files events name; dirty marking, the quiet and burst rules, the near-threshold and threshold rules and the 60-minute cap in place of the rotation where the watcher is live; the real watcher states (`live`, `unavailable`) and the unavailable wording; the drift-governed reconcile interval (6, 12, 24 hours); the `mission.storage.reconciled` telemetry event. After this phase agent growth and updater downloads show within minutes on macOS, and the full walk backs off.

Each phase updates the documentation for the behavior it adds (`docs/storage.md`, `docs/feature-flags.md`, `docs/configuration.md`, `docs/observability.md`, `docs/database-and-migrations.md`).

Not scheduled as tasks:

- **The follow-up issue for a clone-aware figure.** The planning session files it, with this plan's measurements, once the plan is approved.
- **Default-on and retirement of the flag.** Each is its own pull request under `docs/feature-flags.md`, started by the operator after reading the drift recorded on a real machine.

## Acceptance and verification

| ID | Outcome from the issue | Observable result | Proof |
| --- | --- | --- | --- |
| AC-1 | Lifecycle changes show within about a minute with no full walk | Creating, resetting, releasing or removing a slot, capturing or pruning a backup, moves the total and its category while the count of full walks stays unchanged | `test/storage-usage.test.ts` with injected `listDirectories`, unit measurer and clock; Playwright in `e2e/specs/storage.spec.ts` asserting the Overview figures change after a slot is provisioned, a slot is removed and a backup is captured, without **Measure again** |
| AC-2 | No process walks the whole state directory more often than the reconcile | Over a simulated day of hooks, events and restarts, the full walk runs only when the schedule or the operator asks | Fake-clock test counting `listDirectories` calls; a test that a unit walk's argv names exactly one unit |
| AC-3 | Agent growth appears before the next reconcile | Files written inside a leased checkout raise that unit and the total within the interval rules, with the watcher and in fallback rotation | Worker test against a temp directory, which runs wherever the suite runs and is never skipped; policy tests with a fake clock for the rotation, bursts, back-off of the interval and the near-threshold rule; Playwright writing into a fixture checkout, on the rotation and with `MISSION_STORAGE_WATCH=on` |
| AC-4 | After a reconcile the running total matches the walk, and drift is recorded | When no kept unit differs from what the walk counted for it, the total equals the walk's figure. A unit touched during the walk, or one a partial walk could not read, is kept, and the total then equals the walk's total with each kept unit's walked figure replaced by its ledger value. A `storage_reconciles` row and a `daemon.log` line carry signed and absolute drift, the count of kept units and the bytes by which they make the two totals differ | Unit tests for adoption with no kept unit, with a unit touched during the walk and with a partial walk, and for row bounds; route test for `GET /api/storage/reconciles`; Playwright reading the drift wording |
| AC-5 | The limit warning fires within minutes of crossing where the watcher is live, and within the relaxed bound the operator accepted where it is not | Growth past the warning point raises the `storage-limit` problem from the ledger total within the time the "shown within" table gives for each mode, including a large write with few events that crosses the threshold from far below it while its unit's interval is at its cap; with the watcher live the warning starts no later than about 3 minutes after the crossing write even when the deadline walks are queued, slow or failing; hovering at the threshold does not repeat the notification | `test/storage-health.test.ts` for start, the five-minute end rule and occurrence ids; fake-clock tests of the three-minute rule with a busy queue and with an unsized unit whose walks fail; Playwright reading the "may be over" message; fake-clock tests of the threshold rule with the unit's interval at 60 minutes, for a large write and for a tree moved in by one rename (watcher live), and of the rotation's 15-minute cap and near-threshold rule (no watcher); the existing notification Playwright test extended |
| AC-6 | Per-slot sizes stay available and current | A released slot has a size from after its reset; a new slot has one within a minute; the idle-cache plan reports the oldest idle measurement | `test/storage-pool-caches.test.ts`; manager tests that each transition reaches the sink with the right path and reason |
| AC-7 | After a restart the total shows at once, with its age, and no early walk | A second daemon on the same state home answers `GET /api/storage` with the saved total and `updatedAt` before any walk, and schedules the walk from the saved reconcile time | Restart test on a fixture home with a fake clock; Playwright restarting the fixture daemon and reading "As of" |
| AC-8 | Flag off is today's behavior | No worker, no unit walks, no ledger reads; `tracking.mode` reads `walk-only` and no drift is reported | Off and on tests per `docs/feature-flags.md` in every phase, for what that phase adds; the Playwright flag-toggle spec |
| AC-9 | The upgrade is safe | An older database opens, gains both tables, and a newer one reopens unchanged | Seeded upgrade test per the change contracts |
| AC-10 | An update download shows within about a minute with no full walk (macOS, watcher live) | A file written inside an existing updater directory whose interval is at its cap raises the total and the App updates category about a minute after the writes stop (30 seconds of quiet, then the walk, with an idle queue), while the count of full walks stays unchanged | Fake-watcher test with the interval at its cap; Playwright with `MISSION_STORAGE_WATCH=on` writing into an existing `update-downloads/` and reading the App updates row |

Every step runs `npm run typecheck`, `npm run lint`, `npm run konsistent` and its focused tests. Every phase changes a runtime surface and what Settings > Storage shows, so each also runs `npm run build`, `npm run smoke` and `npm run test:e2e` with a Playwright spec for its behavior. Phase 3's telemetry event must pass `test/telemetry-contract.test.ts`. Phase 1 owns AC-4, AC-7 and AC-9; Phase 2 owns AC-1 and AC-6; Phase 3 owns AC-10. AC-2, AC-3, AC-5 and AC-8 are proven in parts: for AC-8, each phase proves that what it adds does nothing with the flag off; for AC-2, Phase 1 proves the schedule and restarts, Phase 2 that hooks, the rotation and unit walks start no full walk, and Phase 3 the same for events and back-off; for AC-3, Phase 2 proves the rotation and Phase 3 the watcher; for AC-5, Phase 2 proves the warning from the running total, the end rule and the rotation's bounds, and Phase 3 the threshold rule with the watcher live.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| APFS maintained directory sizes | Would make a unit's size a constant-time read with no watcher and no walk. Measured: the fast path is refused on ordinary directories, and enabling it uses a control outside the public SDK. Not something to ship on. |
| A separate APFS volume for the state directory | The volume's used space would be an exact, clone-aware total from one `statfs`. Nothing would need to clone across volumes, because pool seeding no longer exists. Still not taken here: it gives only the total (categories and slots still need the ledger), and it needs an operator-run migration of hundreds of GiB and re-registration of every Git worktree. Worth revisiting later as an exact cross-check. |
| Lost free space as the trigger | Volume-wide, so swap and every other program set it off. It is the cause of the issue. The near-threshold rule uses the ledger total instead. |
| Re-size only the changed subdirectory of a unit | Fewer files per walk, but it needs a per-directory ledger and exact event paths. A whole unit is already 0.3 to 2.8 s. |
| A recursive watch on Linux | It walks the tree to register one watch per directory, and a large state directory exceeds the default inotify limit. |
| Electron main notifying the daemon about updates | A second signal path across processes for directories the watcher already covers on the supported platform. |

## Limits and risks

- **Dropped or missed events.** Not visible through `fs.watch`, and none arrive while the daemon is down. Bounded by the reconcile, by marking leased units dirty at startup, and by the back-off resetting on restart. A missed change can stay uncorrected for up to 6 hours, or up to 24 once the interval has backed off. Recorded drift is the measure of how much this matters in practice.
- **Growth under 16 MiB and under 1% of a unit, far from a threshold,** can lag up to that unit's interval, at most 60 minutes. So can shrinkage the events cannot size, such as a deleted file. Many such units together cannot hide a crossing, because the near-threshold band and the threshold are judged on the estimated total. Stated in the documentation.
- **Updater directories are written by the macOS desktop app**, which copies its trees with `/bin/cp`, so each file raises an event. While the watcher is not live there, an updater directory is re-sized only once its own modification time moves, so the one-minute figure for a download holds only while the watcher is live.
- **A tree moved into a unit by a single rename** raises one event that names only the directory, so the growth estimate cannot size it. The worker reports the unit as unsized instead, which brings it forward as a burst does; the size comes from the walk.
- **Where no watcher runs,** a top-level directory that is not a container is re-sized only once its own modification time moves, so growth deeper inside it waits for the reconcile, and so does a warning that depends on it. This is within the relaxed deadline the operator chose.
- **Linux gets the fallback only.** The daemon runs there in CI and the troubleshooting guide covers it; totals inside running checkouts refresh about every 16 minutes at the slowest, plus any wait in the queue, and the reconcile never backs off. CI runs on Linux, so there the worker is exercised against a small fixture directory through `MISSION_STORAGE_WATCH=on`; the FSEvents path itself is exercised when the suite runs on a macOS development machine, and by the measurements above.
- **Hard links between units.** One full walk counts a file that is hard-linked from two units once; a unit walk and the growth estimate count it in each. The ledger can then sit above the walk by the shared size, which is recorded as drift and keeps the reconcile at 6 hours. On APFS package managers clone files instead of linking them, so this mainly concerns Linux.
- **A busy queue.** One unit walk runs at a time. A change-driven walk waits ten times the duration of each walk ahead of it, so the "about a minute" figures for an updater download or a tree moved in hold with an idle queue and stretch to minutes behind a backlog. A deadline walk waits for the deadline walks ahead of it and for one walk already running if that walk is a lifecycle walk, a deadline walk, or a change-driven walk that was already stopped once; any other change-driven walk is stopped for it. Each unit walk is stopped at 5 minutes, or at 10 for a deadline walk that is retried at normal priority. The warning does not wait for any of that: after three minutes it is raised from the worker's estimate, or in its "may be over" form for a folder in a burst, holding an unsized tree, or changed in files or deleted paths the watcher had not seen before. Only that folder's own size waits, at its last known figure, until a walk or the reconcile sizes it. The "may be over" form says the limit cannot be confirmed, so it can appear while the real total is still below the limit, and it stays for as long as a folder that changed cannot be read.
- **Event volume.** An install produces hundreds of thousands of events. They are counted in the worker and reach the daemon as one message every five seconds. If the worker dies it is restarted, and the state reads `unavailable` until it is back.
- **A reconcile that fails or times out** leaves the ledger in place, so the total stays current. The failure is recorded and the interval returns to 6 hours. A walk at background priority took 10.3 minutes where normal priority took 2.6, which is one more reason not to depend on it for freshness.
- **Hook coverage.** A lifecycle path that forgets to call the sink is still caught by the watcher on macOS, by the missing-unit check, and by the reconcile. Drift by category will show it.
- **The figure still overstates clones** in slots seeded before #1898, by an amount this plan does not correct. The follow-up issue carries it.
- **Scope.** Nothing here deletes anything or changes what a cleanup removes. No new cleanup, no change to backup retention, no change to the idle-cache selection rule.
