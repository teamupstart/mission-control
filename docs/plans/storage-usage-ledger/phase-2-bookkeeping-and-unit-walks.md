# Phase 2: Bookkeeping, unit walks and the leased rotation

Part of `docs/plans/storage-usage-ledger/plan.md`. Contracts C1 to C12 are in `docs/plans/storage-usage-ledger/phased-plan.md`.

## Outcome

With the flag on, Settings > Storage reflects a slot or worktree being created, reset, released or removed, and a backup being captured or pruned, within about a minute and with no full walk. Growth an agent causes inside a leased checkout shows on a paced rotation, on every platform. The storage-limit warning and the idle-cache budget read those running figures. On this rotation the warning can follow a threshold-crossing write by about 16 minutes, plus any wait in the queue, which the operator accepted for wherever no watcher runs (the Decisions section of `plan.md`).

## Entry criteria

- Phase 1 is merged.

## Scope

- `StorageUnitSink` (C8) and its attach points.
- The unit queue (C9) with its two request kinds and pacing, and the rotation over leased units.
- The backups unit, the live database files, the minute check of other top-level entries, and the startup listing.
- The limit warning judged on the running total, with its five-minute end rule.
- Per-slot sizes kept current for the idle-cache budget, and `sizesMeasuredAt` taken from them.
- `MISSION_STORAGE_PACE_DIVISOR` (C11), the "Re-measuring" wording, the button's tooltip and the Pool caches age.

Non-goals: the watch worker, event-driven dirty marking, the 60-minute cap, back-off and telemetry (Phase 3). The flag-off path, including `withLiveBackups` and `SETTLED_AT_FINISH`, stays as it is (C6).

## Repository findings

- `WorktreeManager` (`src/server/worktrees/manager.ts`) takes `deps` including `publishChanged`. Its transitions: `acquire` provisions or resets a slot and ends with the lease finalized; `releaseLocked` resets then calls `completeRelease`; `removeSlot` and `removeOrphanLocked` delete; `seedTree` and `removeLeftoverSeedStaging` remove `.seed-staging`. `publish()` fires after each but carries no path.
- Task worktrees are created by `provisionWorktree` and removed by `teardownOneWorktree` in `src/server/dispatcher.ts`, both module-level functions, and by `removeOrphanedTaskCheckout` in `src/server/worktrees/orphaned-task-checkout.ts`. Check worktrees are created and removed by `GitCheckTreeProvider` in `src/server/workflows/check-lease.ts`.
- `forgetRemovedSlots` is reached only through `notifyChanged` of `WorktreeOperationsService`, so releases by tasks, checks and maintenance never reach storage today.
- Leased state is `worktree_slots.state = 'leased'`; live check paths come from the check lease store (`livePaths`); session checkouts from `registry.worktreeSessionInventory()`.
- `throttledDuCommand(platform, root, launcherPresent)` builds the depth-3 walk under `taskpolicy -c background` or `ionice -c 3`.
- `StorageHealthService.advanceAlerts` (`src/server/storage-health.ts`) ends a warning occurrence the moment its condition clears. `databaseBackups.onChange` already calls `storageHealth.recompute()`; the pre-migration capture and `removeLeftoverTemporaries` do not notify.
- `planIdleCache` and `idleCacheSelection` take `slotBytes` and one `sizesMeasuredAt`.

## Implementation steps

Every step applies with the flag on. With it off the code paths of `main` run unchanged (C6).

1. **Unit measurer.** Let `throttledDuCommand` take the `du` arguments, and add a measurer that runs `du -sk -x <unit>` through it and returns `{ bytes, durationMs }`, or null when the unit is gone or unreadable. Injected, so tests never spawn `du`.
2. **Queue.** Add `src/server/storage-unit-queue.ts` (C9) with an injected clock and timers: one walk at a time; at most one pending request per unit, the more urgent kind winning; `lifecycle` requests first, starting at most 10 seconds after the previous walk ended; a `change` walk starting no sooner than 9 times the previous walk's duration after that walk ended, whichever kind it was, and at least 1 second; a queued unit that no longer exists is removed from the ledger instead of walked; a queued key under a container other than the root that names a regular file is dropped (C1); and the result of a walk whose unit was removed after the walk started is dropped (C7). Each finished walk sets the entry (`source: "unit-walk"`, `walkMs`) and counts toward the unit-walk totals in the next reconcile's `detail_json`. Apply `MISSION_STORAGE_PACE_DIVISOR` as C11 lists. Unit walks of every kind keep running while a full walk is in progress; C7 protects their result.
3. **Sink and attach points.** Implement C8 on the monitor: `removed` deletes the entry and records the removal time for C7; the other reasons make a `lifecycle` request. Pass it to `WorktreeManager` as a dependency and call it at the transitions listed above, with the slot's ordinal directory. For the module-level task worktree functions and the `GitCheckTreeProvider` class add one small module-level sink (`setStorageUnitSink`, `storageUnitTouched`) set in `src/server/index.ts`, and call it after a successful create and after a successful removal. Replace the `onWorktreesChanged` wiring on the flag-on path; keep `forgetRemovedSlots` for flag-off.
4. **Rotation.** A dependency `leasedUnitPaths()` wired in `index.ts` from the three readers above, returning the leased units C9 defines (slots that are `leased` or `provisioning`, checkouts of live sessions and live check worktrees), and a dependency `storageThresholds()` returning the warning point and the limit from the saved storage limits, or null when no limit is set. Every minute the monitor makes a `change` request for each leased unit whose interval has elapsed. The interval starts at 2 minutes; a walk that moves the unit by less than 16 MiB and less than 1% doubles it up to 15 minutes; a larger move resets it; while `storageThresholds()` reports a limit and the total is within the larger of 1 GiB and 2% of the limit of its next threshold, the interval does not exceed 4 minutes. Store it in `intervalMs`. By the operator's decision the rotation is not tightened further while a limit is set: a write that crosses a threshold from far below it is sized at that unit's next rotation walk, about 16 minutes later plus any wait in the queue.
5. **Cheap units.** On `databaseBackups.onChange` and once at startup, sum `backups/database` with the existing `allocatedTreeBytes` and set that unit (`source: "bookkeeping"`). On this path the unit replaces both the `withLiveBackups` delta and the `SETTLED_AT_FINISH` re-sum: when a walk is adopted, the folder is summed again in the same step, which is what the re-sum did. In `checkVolume`, with asynchronous `readdir` and `lstat`, read the three database files and set their entries, and read every other top-level entry, every pool directory, and every directory inside `backups/` other than `database`: set a top-level file's entry from it; make a `change` request for a directory that is not a container and has no entry yet or a modification time newer than its entry's `measuredAt`; and for a container whose modification time is newer than its remainder's `measuredAt`, re-read that remainder with one shallow read (C1). Nothing extra is remembered; that request is held to the directory's interval like any other change-driven walk, doubling to 15 minutes. At startup, list the pool, worktree and check-worktree roots with asynchronous `readdir` to remove entries for units that are gone and make `change` requests for directories there that have no entry, so only the sink produces `lifecycle` requests, and treat units leased at startup as due. None of this startup bookkeeping, nor the minute check, clears `tracking.restored` or moves `updatedAt` while it is true (C5).
6. **Publishing.** Coalesce ledger changes into one `onChange` at most every 5 seconds, so `StorageHealthService.recompute()` judges the limit on the running total without publishing per walk. Report `tracking.pendingUnits` as C9 defines it.
7. **End rule.** In `advanceAlerts`, with the flag on, end a `storage-limit` occurrence only after its condition has been false for 5 minutes (divided by C11). The pending-clear time is held in memory: after a restart the saved occurrence continues and the 5 minutes start again. Starting an occurrence stays immediate, and `low-free-space` is unchanged.
8. **Idle-cache budget.** `slotBytes(path)` reads the ledger since Phase 1; the sink and the queue now keep those entries current. Make `sizesMeasuredAt`, at both call sites, the oldest `measuredAt` among the idle slots that have an entry.
9. **Dashboard.** In `MeasureLine`, when `tracking.pendingUnits` is above 0 append "Re-measuring {n} checkout(s)." In ledger mode the button's tooltip becomes "Walk the whole state directory now. Sizes stay current without it." The Pool caches tab shows the age from `sizesMeasuredAt` as it does today.
10. **Documentation.** `docs/storage.md` (what updates when, the rotation and the relaxed warning deadline where no watcher runs, the limits in the source plan's "shown within" table, the end rule), `docs/configuration.md` (`MISSION_STORAGE_PACE_DIVISOR`).

## Data and compatibility

- Writes: `storage_units` rows with `source` `unit-walk` or `bookkeeping`, `walk_ms` and `interval_ms`; fields inside `storage_reconciles.detail_json`. No new column, table or file.
- The pending-clear time for the end rule is memory only, as stated in step 7. The queue's pending requests are memory only. After a restart step 5 requests units with no entry and leased units again; a request that was pending for an idle unit that has an entry is not replayed, and that unit keeps its saved size until the reconcile.
- The module-level sink holds a function reference only.

## Tests and verification

- `test/storage-unit-queue.test.ts` with a fake clock: ordering, single flight, both rest rules, the missing-unit rule, a loose file under a container, a result for a unit removed mid-walk, the divisor.
- `test/storage-usage.test.ts`: each sink reason; a unit walk's arguments name exactly one unit (AC-2); the rotation's doubling, reset and 15-minute cap, a provisioning slot included, and the near-threshold rule holding the interval at 4 minutes (AC-3); with a limit set, a leased unit far below the threshold whose large write crosses it raises the warning at that unit's next rotation walk (AC-5, the rotation part); backups, database and top-level entries, and a directory inside `backups/` other than `database` that is new or whose modification time moved, while a loose file there gets no entry and a container whose modification time moved has its remainder re-read without a walk; the startup listing; a full walk never runs because of any of these (AC-2, the hooks and unit-walk part).
- Manager, dispatcher and check-lease tests that each transition reaches the sink with the right path and reason (AC-6), and that a throwing sink does not fail the transition.
- `test/storage-health.test.ts`: the warning starts from the running total (AC-5); the end rule; unchanged behavior with the flag off. With the flag off the sink does nothing, no unit walk is queued and the minute check reads no extra entry (AC-8, this phase's part). `test/storage-pool-caches.test.ts`: the oldest-measurement rule (AC-6).
- `e2e/specs/storage.spec.ts`, flag on and the fixture daemon started with `MISSION_STORAGE_PACE_DIVISOR=60`: a native slot provisioned by dispatching a fixture task raises the pools row without **Measure again**, which no path does today (AC-1); removing an idle slot through the existing cleanup flow still lowers it (AC-1); **Back up now** raises the backups row (AC-1); writing a large file into a leased fixture slot raises the total on the rotation (AC-3); a limit set just above the total warns after that write (AC-5); the existing desktop-notification test, extended so a total that dips below the warning point and returns inside the end-rule window fires no second notification (AC-5); with a `du` wrapper on the fixture daemon's `PATH` that waits while a marker file exists, as the fixture already shadows `git`, the line reads "Re-measuring 1 checkout." and loses it once the marker is removed; Phase 1's restart spec still passes. Each case also asserts that `GET /api/storage/reconciles` lists no new walk.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, the focused tests, `npm run build`, `npm run smoke`, `npm run test:e2e`.

## Exit criteria

The tests above pass; the flag-off tests from Phase 1 still pass unchanged; no code path outside the queue spawns a unit walk; the pull request describes any deviation from this file.

## Handoff to Phase 3

Phase 3 may rely on: the queue's two request kinds and pacing; the rotation; `storageThresholds()`; `intervalMs` and its doubling rule; `leasedUnitPaths()`; the coalesced publish; the unit-walk totals in `detail_json`. It adds the `deadline` kind, changes who produces `change` requests where the watcher is live and raises the cap there to 60 minutes. It must leave the rotation working wherever the watcher is not live.

## Audit record

- 2026-11-30: the rotation was placed here, not in Phase 3, so the queue's `change` kind has a producer in the phase that creates it and AC-3 holds on Linux after this phase alone.
- 2026-11-30: checked against Phase 1 (uses its columns, C7 and the 6-hour schedule unchanged) and Phase 3 (which adds a producer, a cap and the `deadline` kind).
- 2026-11-30, Plan Validation repair round 1: `storageThresholds()` named as the limit reader; leased units widened to provisioning slots; unit walks no longer wait for a full walk; a test added for a threshold-crossing write on the rotation. A 4-minute rotation while a limit is set was drafted and then withdrawn on the operator's decision, so the rotation keeps its 15-minute cap and near-threshold rule and this phase builds two request kinds.
- 2026-12-03, Plan Validation repair round 2: the withdrawn 4-minute rotation and its `deadline` requests were removed from this file's outcome, scope, steps and tests, which now describe the 15-minute rotation the operator chose.
- 2026-12-03, Plan Validation repair round 3: the minute check in step 5 now reads the children of `backups/` other than `database`, and requests a directory that has no entry yet, so the unit table in `plan.md` and this step agree. Loose files there stay in the container's remainder, which a shallow read keeps current (C1), and the queue drops a result for a unit removed mid-walk (C7).
