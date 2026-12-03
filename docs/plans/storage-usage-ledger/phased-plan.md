# Storage ledger: phased implementation

Implementation index for `docs/plans/storage-usage-ledger/plan.md` (issue #1869). The source plan states the design and its reasons. This file states how the work is split, what each phase may rely on, and the contracts no phase may change alone.

## Decisions carried in

Submitted by the operator on 2026-11-30 and already applied in `plan.md`:

- The change signal is FSEvents through `fs.watch` in a worker thread, with a rotation over leased units where no watcher runs.
- The total stays in allocated bytes, as `du` counts them. A clone-aware figure is a follow-up issue, not part of these phases.
- The full reconcile starts at 6 hours and backs off to 24 hours while recorded drift stays small. The operator's note: "this has already been pushed back to 6 hours, so lets start at 6 hours."
- Where no watcher runs, the storage-limit warning deadline is relaxed: the 15-minute rotation stays as it is. Decided on 2026-11-30 in Plan Validation repair round 1, when the operator was offered a 4-minute rotation and chose "Relax it there: keep the 15-minute rotation and accept a later warning without a watcher".
- A phased implementation plan with scheduled tasks.

## What the repository showed

Checked against `main` at `f5026f03b`.

| Finding | Consequence for the phases |
| --- | --- |
| #1870 is merged: the walk is six-hourly, at background priority, with a one-hour limit, and `throttledDuCommand` in `src/server/storage-usage.ts` builds its command | No prerequisite phase. Phase 2 generalizes that function to size one unit |
| `CURRENT_DATABASE_SCHEMA_VERSION` is 71 in `src/server/db.ts` | Phase 1 takes the next version for both tables and creates every column later phases need, so Phases 2 and 3 add no migration |
| Unit and Playwright suites in CI run on Linux only; the macOS job is packaging | The watcher cannot be proven by CI through FSEvents. The worker is written to run on any platform, the daemon decides where to start it, and `MISSION_STORAGE_WATCH=on` lets the Linux suite drive it against a small fixture directory |
| The Playwright daemon fixture has `restart()` and takes extra environment (`e2e/fixtures/daemon.ts`); specs turn a flag on through `PUT /api/feature-flags` | Restart and pacing behavior can be driven in a browser spec. `MISSION_STORAGE_PACE_DIVISOR` makes minute-scale pacing run in seconds there |
| `WorktreeManager` takes its collaborators as `deps` (`publishChanged` among them); `provisionWorktree` and `teardownOneWorktree` in `src/server/dispatcher.ts` are module-level functions | Phase 2 passes the sink to the manager as a dependency and reaches the module-level functions through one small module-level sink, instead of widening their signatures |
| With the flag off the daemon must behave as it does today, including `withLiveBackups` and the `SETTLED_AT_FINISH` re-sum | Those stay on the flag-off path until the flag is retired. Phase 2 replaces them only on the flag-on path |
| Worker threads are separate esbuild entries chained from `build:server` in `package.json` (`build:loop-watchdog` is the model) | Phase 3 adds one build entry for the watch worker; `npm run build` and `npm run smoke` are part of its bar |
| Telemetry events are defined in `src/shared/telemetry-catalog.ts` and captured in `src/server/telemetry/diagnostics.ts`; `mission.daemon.loop_stall` is the nearest model | Phase 3 defines the reconcile event once, after every fact it carries exists, so the event is not versioned twice |
| The source plan's draft listed six steps, with a dashboard step and a documentation step of their own | Regrouped into three vertical phases. Each phase carries its own wording in Settings > Storage, its Playwright spec and its documentation |

## Sizing and phase count

Estimated production code added or materially changed, tests excluded: **1,600 to 2,400 lines**. Assumptions: a pure ledger module and its store (about 300), monitor, route, schema and flag work (about 400), the unit queue, rotation and attach points (about 650), the worker with its growth estimate, its supervisor and the dirty rules (about 450), back-off and telemetry (about 200).

That is far above the one-phase threshold, and the work crosses a migration, six lifecycle owners in controlled files and a new worker thread. Three phases:

| Phase | File | Outcome | Estimate | Depends on |
| --- | --- | --- | --- | --- |
| 1 | `phase-1-ledger-foundation.md` | The total is saved, shown at once after a restart, and every full walk is recorded with its drift | 600 to 800 | Planning session only |
| 2 | `phase-2-bookkeeping-and-unit-walks.md` | Lifecycle changes show within about a minute and agent growth shows on a rotation, on every platform, with no full walk | 550 to 800 | Phase 1 |
| 3 | `phase-3-change-signal-and-back-off.md` | On macOS, growth is seen from file-change events and the full walk backs off toward once a day | 450 to 800 | Phase 2 |

Why not fewer:

- **Phases 1 and 2 together** would be about 1,400 lines touching `db.ts`, the wire contract, the registry event and six lifecycle owners in one pull request. Phase 1 alone isolates the migration and the wire contract behind behavior that is testable without anything else: a restart shows the saved total, and each walk writes its record.
- **Phases 2 and 3 together** would put a new worker thread and build entry, the most timing-sensitive tests in the plan, behind the same review as the lifecycle hooks. The rotation in Phase 2 must work alone in any case, because it is what Linux runs for good and what macOS runs when the watcher is down. Merging it first proves that fallback before anything depends on events.

Why not more: back-off and telemetry are about 200 lines and exist only because the watcher does, so they ride with Phase 3. The dashboard wording and the documentation ride with the behavior they describe.

## Dependency graph

```mermaid
flowchart LR
  S["Planning session: plan files on main"] --> P1["Phase 1: ledger foundation"]
  P1 --> P2["Phase 2: bookkeeping, unit walks, leased rotation"]
  P2 --> P3["Phase 3: change signal, back-off, telemetry"]
```

The phases are serial. Phases 2 and 3 both rework `src/server/storage-usage.ts` and the queue, so no two can run concurrently. Merge order is 1, 2, 3.

## Cross-phase contracts

Each contract is stated here once. A phase file refers to it by number and does not restate it differently.

**C1. Unit keys.** `storageUnitKey(roots, path)` in `src/server/storage-unit-key.ts` (Phase 1) returns the key for a path under the state directory, or null: relative and `/`-separated; cut to three segments under `worktree-pools/`, to two under `worktrees/`, `check-worktrees/` and `backups/`, and to one elsewhere. It compares strings only and does no I/O. `roots` is the state directory as configured and as resolved once at startup, so either spelling of a path matches. The module has no imports, so the Phase 3 worker loads it the way `loop-watchdog-worker.mjs` loads `loop-watchdog-capture.ts`. Every phase gets keys from this function. `slotBytes` keeps its existing `realpath` fallback for a path beneath neither root. A container directory (the root, `worktree-pools`, each pool, `worktrees`, `check-worktrees`, `backups`) also has a remainder entry under its own relative path, `""` for the root, holding its walked size minus the units inside it. A regular file directly inside a container other than the root is not a unit: its bytes belong to that container's remainder, and a request that names one is dropped. A remainder is set by a reconcile, or by a shallow read of the container (its own blocks plus the regular files directly inside it) when the worker reports the container (C12) or the minute check finds the container's modification time newer than the remainder's `measuredAt`. A shallow read that hits a read error keeps the remainder. No unit walk runs on a container's key.

**C2. Ledger entry.** `{ key, bytes, measuredAt, source, walkMs, intervalMs }`, where `source` is `"reconcile"`, `"unit-walk"` or `"bookkeeping"`, and `walkMs` and `intervalMs` are null until a unit walk has run and are kept when a reconcile replaces the entry. Phase 1 writes `reconcile` entries. Phase 2 writes the other two sources, `walkMs` and `intervalMs`.

**C3. Tables.** Phase 1 creates both, in `createSchemaObjects` and `migrate()`, under one schema version:

- `storage_units(key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, measured_at INTEGER NOT NULL, source TEXT NOT NULL, walk_ms INTEGER, interval_ms INTEGER)`
- `storage_reconciles(id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, finished_at INTEGER, trigger TEXT NOT NULL, outcome TEXT NOT NULL, walked_bytes INTEGER, ledger_bytes INTEGER, drift_bytes INTEGER, abs_drift_bytes INTEGER, detail_json TEXT NOT NULL)`

`trigger` is `scheduled`, `manual` or `first`. `outcome` is `complete`, `partial` or `failed`. `detail_json` carries drift by category, the five units that drifted most, units adopted and kept with `keptDeltaBytes` (the adopted total minus the walked total, which is zero when no unit was kept), unit walks and their total duration since the previous reconcile with the count that ended `partial` or `failed`, the watcher state and `nextIntervalMs`. Phases 2 and 3 fill fields inside `detail_json` and add no column. The table keeps its newest 200 rows.

**C4. Persistence cadence.** Changed ledger rows are written in one transaction at most every 30 seconds, when a reconcile is adopted, and at shutdown. The daemon is the only writer.

**C5. Wire fields.** Phase 1 adds these optional fields to `StorageUsageSchema` and no later phase changes their shape:

- `updatedAt: number | null`: when a ledger entry last changed or a reconcile last confirmed the total; while `tracking.restored` is true it stays at the value loaded from SQLite, the later of the newest saved `measured_at` and the newest reconcile's finish
- `tracking: { mode: "walk-only" | "ledger", watcher: "live" | "unavailable" | "off", pendingUnits: number, restored: boolean }`, where `restored` is true from startup, when the total was loaded from SQLite, until the first reconcile is adopted or the first unit walk finishes; startup bookkeeping and the minute check do not clear it
- `reconcile: { startedAt, finishedAt, durationMs, trigger, outcome, driftBytes, absDriftBytes, nextDueAt } | null`, where `driftBytes`, `absDriftBytes` and `nextDueAt` are null with the flag off

`watcher` is `live` from the worker's `ready` message until it exits; `unavailable` when the watcher is wanted but not running (a platform it is not started on, a failed start, a crash); `off` when no watcher is wanted (the flag is off, `MISSION_STORAGE_WATCH=off`, or the phase that adds it has not merged). Phases 1 and 2 report `off`; Phase 1 reports `pendingUnits: 0` and Phase 2 the real count; Phase 3 reports all three watcher states. `measuredAt`, `durationMs`, `measuring` and `startedAt` keep meaning the last full walk.

**C6. The flag.** `storage-ledger`, declared by Phase 1 as a preview flag that sessions can read and cannot change. With it off, the daemon behaves as it does on `main` today, except that each walk also writes its `storage_reconciles` row and `daemon.log` lines and, from Phase 3 and with telemetry enabled, its telemetry event. Every behavior a later phase adds is gated on it, and each phase keeps the flag-off tests passing.

**C7. Kept units.** When a reconcile is adopted, a kept unit holds its ledger state and contributes no drift. A unit is kept when its entry was written or removed after the walk started; and, from a partial reconcile, when the walk did not list it or the walk's error output names it and its walked figure is lower than its entry. Every other listed unit takes the walk's figure, and the running total equals the walk's total plus `keptDeltaBytes` (C3): equal to the walk's total when no unit was kept, and otherwise differing from it by exactly the kept units. Phase 1 implements the rule in general; Phases 2 and 3 rely on it instead of pausing unit walks while a reconcile runs, and Phase 2's re-sum of the backup folder at adoption makes that unit a kept unit when the sum differs. Removal times are held in memory for the length of a full walk or a unit walk, and the queue drops the result of a unit walk whose unit was removed after that walk started. A walk in flight ends with the daemon, so a restart loses nothing. A partial reconcile forgets nothing.

**C8. The sink.** `StorageUnitSink.touched(path, reason)` with `reason` one of `"created"`, `"reset"`, `"released"`, `"removed"` (Phase 2). It never throws into its caller and does no I/O.

**C9. The unit queue.** `src/server/storage-unit-queue.ts` (Phase 2) owns every unit walk. Phase 2 builds it with two kinds of request. `lifecycle` requests come from the sink only, go before `change` requests and start at most 10 seconds after the previous walk. `change` requests are held to the 10% bound in the pacing table in `plan.md`; Phase 2 runs waiting ones longest wait first, and Phase 3 puts units in a burst first, then unsized units, then the largest `growthBytes`, ahead of the rest. Phase 3 adds a third kind, `deadline`, for the threshold rule of C12: `deadline` requests go before every other kind, start with no rest after the previous walk, and run largest estimated growth first, a burst or unsized unit counting as the largest; a `change` walk in progress is stopped and its unit re-queued when one arrives, unless that walk was already stopped once, and a `lifecycle` or `deadline` walk in progress finishes first. A walk the queue stops yields no result: no doubling and no count. The queue holds at most one pending request per unit, the more urgent kind winning, and runs one walk at a time.

A unit walk ends in one of four results: `ok` sets the entry; `gone`, when the unit's path does not exist, removes it; `partial`, when `du` printed a total but could not read everything, raises the entry to that total if it is higher and otherwise keeps it; `failed`, when there is no total or the walk reached its 5-minute limit, keeps it. After `partial` or `failed` the unit's interval doubles. A `deadline` walk that reaches the limit is run once more at normal priority before it counts as `failed`; if it still fails and the worker holds an estimate for the unit, the entry is raised by that `growthBytes` with `source: "bookkeeping"`. `pendingUnits` in C5 is the number of units queued or being walked.

Phase 2 feeds `change` requests from three producers: the rotation over leased units, which are what `leasedUnitPaths()` returns (slots that are `leased` or `provisioning`, checkouts of live sessions and live check worktrees), the minute check, and the startup listing. A unit's interval is capped at 15 minutes where the watcher is not live and at 60 minutes, for every unit, where it is. `storageThresholds()` gives the monitor the warning point and the limit, or null when no limit is set; the rotation uses it for the near-threshold rule. Phase 3 feeds requests from events where the watcher is live and leaves the rotation in place everywhere else. Nothing outside the queue starts a unit walk.

**C10. Reconcile schedule.** With the flag on, the next reconcile is due at the later of "the newest reconcile's start plus the current interval" and "startup plus 2 minutes". Phase 1 fixes the interval at 6 hours. Phase 3 makes it 6, 12 or 24 hours through `nextIntervalMs` in C3 and returns it to 6 hours after a restart. With the flag off the daemon keeps today's timers: two minutes after start, then every 6 hours. **Measure again** runs one on request in every phase, flag on or off.

**C11. Environment overrides.** `MISSION_STORAGE_PACE_DIVISOR` (Phase 2): a positive integer, default 1. It divides the queue's rests, the per-unit intervals and their caps, the dirty rules' durations in Phase 3, the rotation's one-minute tick and the five-minute end rule. It does not divide the reconcile interval, the 30-second persistence cadence, the 5-second publish coalescing, the minute check, the 5-minute unit-walk limit or the worker's 5-second posting period. `MISSION_STORAGE_WATCH` (Phase 3): `auto` (default, the watcher runs on macOS only), `on` or `off`. Both are documented in `docs/configuration.md` by the phase that adds them.

**C12. Growth estimate and the threshold rule (Phase 3).** The worker posts `{ type: "events", units: [[key, { events, growthBytes, burst, unsized }], ...], containers: [key, ...] }`. `events` counts events for the unit since its last walk started. `containers` lists each container in which an event named a regular file directly inside it; the monitor re-reads that container's remainder (C1) and the event is counted for no unit. `burst` is true from 1,000 events, and from then the worker reads nothing more for that unit. Until then the worker reads one `lstat`, when it posts, for each path named by an event in that period. For a file, `growthBytes` is the sum, since the unit's last walk started, of each file's rise in allocated bytes over what the worker last saw for it: a file not seen before counts in full and a missing path counts as nothing. For a directory the worker has not seen, it reads one `readdir` at its next post after that one; `unsized` turns true if the directory then holds an entry that no event has named, which is a tree that arrived by one rename and whose contents the estimate cannot see.

The daemon posts `{ type: "walked", key, startedAt }` after each `ok` walk of a unit, and after the raise C9 defines for a `deadline` walk that failed, which clears what the worker counted for that unit before the walk started and keeps what it counted after, so writes made during a walk leave the unit dirty. After a `partial` or `failed` walk nothing is posted, so the unit's counts stay in the estimated total and it remains dirty; the worker keeps what it remembers, at most 1,000 files and directories per unit. A report with `burst` or `unsized` true, or with `growthBytes` of at least 16 MiB or 1% of the unit's entry, resets the unit's interval to 2 minutes at once.

The estimated total is the running total plus the `growthBytes` of every dirty unit. While a storage limit is set, the near-threshold rule in `plan.md` is judged on the estimated total; a due unit with `burst` or `unsized` true is requested as `deadline` and not `change`; and once the estimated total has reached its next threshold, every dirty unit with any `growthBytes` has its interval reset to 2 minutes and is requested as `deadline` when due. On every transition of the watcher to `live`, the monitor itself treats each leased unit and each top-level directory that is not a container as `unsized` once, because writes made while nothing was listening raised no events.

## Requirement ownership

| Requirement from `plan.md` | Owner |
| --- | --- |
| Ledger, tables, migration, persistence cadence | Phase 1 |
| Reconcile adoption, drift record, `daemon.log` lines, `GET /api/storage/reconciles` | Phase 1 |
| Restart shows the saved total; persisted reconcile schedule | Phase 1 |
| `storage-ledger` flag, the wire fields in C5, and `slotBytes` answered from the ledger | Phase 1 |
| Measure line: "Updated", "As of", last full check and drift | Phase 1 |
| `StorageUnitSink` and its attach points | Phase 2 |
| Unit queue, pacing, lifecycle priority, missing-unit rule | Phase 2 |
| Leased rotation, per-unit interval, near-threshold rule on the rotation | Phase 2 |
| Shallow re-read of a container's remainder (C1), from the minute check | Phase 2 |
| Backups unit, database files, other top-level entries, startup listing | Phase 2 |
| Limit warning on the running total and its five-minute end rule | Phase 2 |
| Per-slot sizes kept current between walks; `sizesMeasuredAt` from them; "Re-measuring" wording and the button's tooltip; Pool caches age | Phase 2 |
| Watch worker, dirty marking, quiet and burst rules, 60-minute cap, near-threshold rule for event-driven units | Phase 3 |
| Growth estimate, threshold rule, container reports and the `deadline` request kind (C12, C9); updater freshness (AC-10) | Phase 3 |
| Real watcher states (`live`, `unavailable`) and the unavailable wording | Phase 3 |
| Reconcile back-off (6, 12, 24 hours) | Phase 3 |
| `mission.storage.reconciled` telemetry event | Phase 3 |
| Follow-up issue for a clone-aware figure | Planning session, at approval |
| Default-on and retirement of the flag | Not scheduled; operator-started later |

Acceptance ids from `plan.md`: Phase 1 owns AC-4, AC-7 and AC-9. Phase 2 owns AC-1 and AC-6. Phase 3 owns AC-10. AC-2, AC-3, AC-5 and AC-8 are proven in parts. AC-8: each phase proves that what it adds does nothing with the flag off. AC-2: Phase 1 proves the schedule and restarts; Phase 2 that hooks, the rotation and unit walks start no full walk and that a unit walk names one unit; Phase 3 the same for events and back-off. AC-3: Phase 2 proves the rotation and Phase 3 the watcher. AC-5: Phase 2 proves the warning from the running total, the end rule and the rotation's bounds; Phase 3 proves the threshold rule with the watcher live.

## Final verification

After Phase 3 merges, on a macOS machine with the flag on: Settings > Storage shows "Updated" within minutes of an install inside a checkout; removing a slot lowers the total at once; a daemon restart shows "As of" and starts no walk before the schedule allows; `GET /api/storage/reconciles` lists each walk with its drift; and `daemon.log` shows no full walk between scheduled reconciles. The recorded drift from that machine is the evidence the operator reads before the default-on stage.

## Audit record

- 2026-11-30, after Phase 1 was written: the tables in C3 carry `walk_ms`, `interval_ms` and `detail_json` from the start, so later phases need no migration.
- 2026-11-30, after Phase 2 was written: the rotation moved from the watcher phase into Phase 2, so the unit queue has a `change` producer in the phase that creates it and AC-3 is met on Linux without Phase 3. `plan.md` was updated to match.
- 2026-11-30, after Phase 3 was written: `tracking.restored` and `reconcile.nextDueAt` were added to C5 and to `plan.md`, because the "As of" and "Next full check" wording in Phase 1 needs them and Phase 3 changes how `nextDueAt` is computed, not its shape.
- 2026-11-30, full-set audit: every row of the ownership table names one owner; no phase's tests use a surface a later phase builds; the flag-off code paths (`withLiveBackups` in `storage-health.ts` and the `SETTLED_AT_FINISH` re-sum in `storage-usage.ts`) are kept by Phase 2, as its non-goals state.
- 2026-11-30, second independent review: startup requests for unknown units made `change` kind so the lifecycle kind is fed by the sink alone; container directories excluded from the minute check and from events; `updatedAt` frozen while `restored`; the lost pending request for an idle unit stated.
- 2026-11-30, Plan Validation repair round 1: both judges found that a unit which had backed off (60 minutes with the watcher, 15 on the rotation) could delay an updater download or a threshold-crossing write far past the stated times. Added the growth estimate, the threshold rule and the `deadline` request kind (C12 and C9, Phase 3), AC-10 for updater freshness, and tests of each with the interval already at its cap. Sizes are read when the worker posts; an interval at the 2-minute minimum does not hold back the quiet rule; unit walks no longer wait for a reconcile; `storageThresholds()` is named as the limit reader; leased units include provisioning slots. `plan.md`'s pacing and "shown within" tables, Phase 2 and Phase 3 were updated together.
- 2026-11-30, operator decision in the same round: a 4-minute rotation for the no-watcher case was drafted, offered and declined. The rotation keeps its 15-minute cap and near-threshold rule, the `deadline` kind is built in Phase 3 where its only producer is, and `plan.md` records the relaxed warning outcome for the no-watcher case as the operator's explicit change, and the update case there as a stated limit.
- 2026-12-03, Plan Validation repair round 2: the declined 4-minute rotation had still been in the files the judges read. It is now gone from `plan.md`, C9, C11 and Phase 2, with their warning claims and tests restated for the 15-minute rotation. The Phase 3 estimate stays at 450 to 800 lines, the figure its task was scheduled with: the growth estimate and the `deadline` kind add about 100 lines, which that range already covers, so the total stays at 1,600 to 2,400.
- 2026-12-03, Plan Validation repair round 3: two gaps closed. The minute check now also reads the children of `backups/` other than `database`, which the unit table in `plan.md` already promised and Phase 2 had excluded with the container. And a tree moved into a unit by one rename, which raises a single event naming only the directory, is reported as `unsized` (C12) and brought forward like a burst, with a `deadline` walk while a limit is set, so it no longer waits out a 60-minute interval. The near-threshold band and the threshold are now judged on the estimated total (C12), so many units each growing by less than the per-unit reset cannot cross a threshold unseen.
- 2026-12-03, judge-style review before the round 3 save: `walked` now carries the walk's start, so writes during a unit's own walk keep it dirty; a transition of the watcher to `live` marks leased units and top-level directories unsized once, covering writes made while nothing was listening; reaching the threshold resets the interval of every unit with estimated growth; loose files inside a container other than the root belong to its remainder and are never units, so the minute check reads only directories inside `backups/`; a partial reconcile forgets nothing; a walk result for a removed unit is dropped; hard links between units are recorded as a limit; AC-8 is proven in parts; `adopt` and `fold` have one signature each; C9 lists every producer of `change` requests and both caps.
- 2026-12-03, re-check of that review: a loose file inside a container no longer waits for the reconcile, because the container's remainder is re-read by one shallow read when the worker reports it or its modification time moves (C1, C12); the sentences that said an untouched unit is never re-sized now except the one walk at each transition of the watcher to `live`; `events` and `growthBytes` are counted "since the last walk started" everywhere.
- 2026-12-03, Plan Validation repair round 4: three points settled. "Matches the walk" is now exact: the adopted total equals the walk's total plus `keptDeltaBytes`, which is zero unless a unit changed during the walk (C7, C3, AC-4, Phase 1). A unit walk has four results, so an unreadable unit keeps its last known size and only a missing one is removed, and a partial reconcile cannot lower a unit its errors name (C9, C7, Phases 1 and 2). And the queue's behavior under backlog is defined: `deadline` walks go first with no rest, largest estimate first, and stop a `change` walk in progress, with a backlog timing test in Phase 3 and the remaining wait recorded as a limit in `plan.md`.
- 2026-12-03, judge-style review of the round 4 repair: `walked` is posted only after an `ok` walk, so a failed walk no longer clears a unit's estimated growth; a walk the queue stops yields no result; kept units now include those a partial walk did not list or could not lower, so the total always equals the walk's total plus `keptDeltaBytes`; the backup folder's sum, the shallow read and the minute check keep the entry on a read error; waiting `change` requests have an order and a walk is stopped for a `deadline` request at most once; a `deadline` walk that reaches the limit is retried at normal priority and then falls back to the worker's estimate; the queue wait is stated beside the "shown within" table and in Limits.
- 2026-11-30, independent review of all five files: `storageUnitKey` moved to an import-free, I/O-free module (C1); `restored` given one definition that startup bookkeeping cannot clear (C5); AC-2 split by phase like AC-3; `slotBytes` and the wire fields assigned to Phase 1 and the tooltip to Phase 2; the 10% bound restated for change-driven walks with no upper limit on the rest; the minute check stated as running on every platform; what `MISSION_STORAGE_PACE_DIVISOR` divides listed in C11.
