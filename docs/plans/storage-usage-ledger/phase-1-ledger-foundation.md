# Phase 1: Ledger foundation

Part of `docs/plans/storage-usage-ledger/plan.md`. Contracts C1 to C12 are in `docs/plans/storage-usage-ledger/phased-plan.md`.

## Outcome

With the `storage-ledger` flag on, the state directory's sizes are held in a ledger saved in SQLite. A daemon restart shows the saved total at once, with its age, and starts no full walk before the schedule allows. Every full walk, flag on or off, leaves a record of when it ran, how long it took and how far the ledger had drifted from it.

No size becomes fresher between walks in this phase. That is Phase 2.

## Entry criteria

- The planning pull request has merged, so this file and its siblings are on `main`.
- No phase dependency.

## Scope

- The ledger module, its two tables and their store.
- `StorageUsageMonitor` reading from and writing to the ledger when the flag is on.
- Reconcile adoption, the drift record, the `daemon.log` lines and `GET /api/storage/reconciles`.
- The persisted reconcile schedule and the restart behavior.
- The `storage-ledger` flag, the wire fields in C5, and the measure line wording that uses them.

Non-goals: lifecycle hooks, unit walks, the rotation, the backups unit and any change to `withLiveBackups` (Phase 2); the watcher, back-off and telemetry (Phase 3).

## Repository findings

- `StorageUsageMonitor` (`src/server/storage-usage.ts`) keeps `last: StorageMeasurement` in memory and builds it in `measurementFrom` from the depth-3 listing. `usage()`, `measurement()` and `slotBytes(path)` are its read surface; `forgetRemovedSlots()` edits `last` in place.
- The monitor is constructed in `src/server/index.ts` beside `StorageHealthService`, after the database is open, and started with `firstMeasureMs` of 2 minutes and `measureEveryMs` of 6 hours.
- `GET /api/storage` and `POST /api/storage/usage/measure` are in `src/server/routes.ts`; the aggregate reaches browsers through `registry.setStorageHealth` and the `storage_health` event, merged by `mergeStorageHealth` in `src/web/useStorage.ts`, which orders answers by `usage.startedAt`.
- New tables go in `createSchemaObjects` and in `migrate()` in `src/server/db.ts`, with `CURRENT_DATABASE_SCHEMA_VERSION` raised (96 at `d19b61723`; take the next free version). `docs/agent-guides/change-contracts.md` requires an upgrade test seeded with an older database and forbids backticks inside the SQL template.
- Flags are declared in `src/shared/feature-flag-registry.ts` with `id`, `label`, `description`, `stage`, `sessionSetting` and `keywords`. Declare this one's session policy in the registry so that a session can read it and cannot change it, which is what `docs/feature-flags.md` says of `orphaned-worktree-reclaim`. The server reads flags with `featureEnabled` and `onFeatureFlagsChanged` from `src/server/feature-flags/index.ts`.
- `MeasureLine` in `src/web/components/StorageSettingsPanel.tsx` renders "Measured ... ago, in Ns." and the **Measure now** / **Measure again** button.

## Implementation steps

1. **Ledger module.** Add `src/server/storage-unit-key.ts` with `storageUnitKey` (C1) and nothing else, and `src/server/storage-ledger.ts`, with no I/O: the entry type (C2) and a `StorageLedger` class holding a map of entries with `set`, `remove`, `entries`, `changedSince`, and `fold()` returning the existing `StorageMeasurement` shape (total, categories from `STORAGE_CATEGORIES`, pools, `slotBytes`). Container remainders follow C1. `fold` must give the same categories and total as `measurementFrom` does for the same listing; pin that with a test that runs both.
2. **Adoption.** Add `adopt(listing, rootFiles, walkStartedAt)` to the ledger. For each listed unit that is not kept it takes the walk's figure with `source: "reconcile"` (keeping an entry's `walkMs` and `intervalMs`) and returns the walk's figure minus the entry as that unit's drift. A unit the ledger holds that a complete walk did not list, and that is not kept, has drift equal to minus its entry and is then forgotten; a partial walk forgets nothing. It adds units the ledger did not know, sets each container's remainder, and applies C7: an entry written after `walkStartedAt`, or a key removed after it (keep a short-lived set of removal times), is a kept unit, which holds its ledger state and contributes no drift. From a partial walk, a unit the walk did not list, or one the listing's `unreadable` keys name whose walked figure is lower than its entry, is kept too. `adopt` returns the kept count and `keptDeltaBytes` with the drift. For the `unreadable` keys, let `duListing` return those keys, taken from the paths in `du`'s error lines through `storageUnitKey`.
   `du` lists directories only, so the monitor reads the root's own files and the root directory itself with one asynchronous `lstat` each when a walk finishes and passes them to `adopt` as `rootFiles`. Every top-level file has its own entry, which is where the live database category comes from, and is a kept unit in every reconcile (C7). The gap between the files' `lstat` sum and what the walk counted for them, which is the walked root total less its listed directories and the root directory's own blocks, goes into `keptDeltaBytes`, so a file that grew after `du` passed it, such as the WAL, neither breaks the match with the walk nor hides in a remainder. The root's remainder is the root directory's own blocks.
3. **Tables and store.** Create the tables in C3 and a small store (`readUnits`, `writeUnits(changed, removedKeys)`, `appendReconcile`, `latestReconcile`, `listReconciles(limit)`, trimming to 200 rows on append). Inject it into the monitor as a dependency so tests use an in-memory fake. Follow C4 for when units are written; stop the 30-second timer in the function `start()` returns and flush there.
4. **Monitor.** With the flag on: fill the ledger at construction from `readUnits()`, and set `measuredAt`, `durationMs` and `startedAt` from `latestReconcile()` so the page has its last-check line; answer `measurement()`, `usage()` and `slotBytes` from `fold`; on each finished walk call `adopt`, then publish; make `forgetRemovedSlots` remove ledger entries. Report `updatedAt`, `tracking` and `reconcile` per C5, with `tracking.restored` and `updatedAt` as C5 defines them, and `reconcile.nextDueAt` from C10. The monitor resolves the state directory once at construction and passes both spellings to `storageUnitKey`. With the flag off keep today's code path and report `tracking.mode: "walk-only"`. On `onFeatureFlagsChanged`: turning on fills the ledger from the last listing held in memory, or from `readUnits()` as a restart does when none is held, and C10's first-walk rule applies while no kept record shows a reconcile adopted into the ledger; turning off drops back to the last walk and leaves the saved rows in place.
5. **Reconcile record.** For every walk, flag on or off, append a `storage_reconciles` row (drift fields null with the flag off or when no ledger existed) and log one line at start and one at finish, for example `[mission-control] storage walk finished trigger=scheduled outcome=complete duration_ms=... total_bytes=... drift_bytes=... abs_drift_bytes=... kept_units=... kept_delta_bytes=...`. A failed or timed-out walk writes `outcome: "failed"`.
6. **Schedule.** Implement C10 with a 6-hour interval: compute the first delay from `latestReconcile()` instead of always waiting 2 minutes, with the flag on and a seeded ledger. Each adoption writes `adopted: true` in its record (C3). Until a kept record has it, the ledger is unseeded and walks 2 minutes after startup, or 2 minutes after the flag turns on, whatever the newest record says and whatever entries exist. With the flag off keep today's schedule exactly.
7. **Route.** `GET /api/storage/reconciles` returns the stored rows, newest first, through a zod schema in `src/shared/storage-health.ts`. It answers 503 without the monitor, like its neighbors.
8. **Dashboard.** In `MeasureLine`, when `tracking.mode` is `ledger`: "Updated {age}. Last checked against a full walk {age}: matched within {percent}." using `reconcile.absDriftBytes` over the total; when `absDriftBytes` is null the sentence ends at "{age}."; before any reconcile, "Updated {age}."; while `tracking.restored`, "As of {age}, from before the daemon restarted. Next full check {in time}." from `reconcile.nextDueAt`. Keep today's text for `walk-only`, and today's button and tooltip in both modes. Give `measurementOrder` in `src/web/useStorage.ts` `updatedAt` as its last tie-break, after `measuredAt`.
9. **Documentation.** `docs/storage.md` (the ledger, the restart behavior, the record of walks), `docs/feature-flags.md` (the flag, its off and on behavior, its tests), `docs/database-and-migrations.md` (the two tables).

## Data and compatibility

- Memory only: the removal times C7 needs, kept for the length of a walk.
- Writes: `storage_units` and `storage_reconciles` in `harness.db`, per C3 and C4, and two lines per walk on the daemon's console output, which the supervisor appends to `daemon.log`. No other file.
- The five units recorded in `detail_json` are relative paths under the state directory. They stay on the machine and are returned only by the daemon's own API.
- An older daemon opening a newer database is already refused by the schema version check. A newer daemon opening an older database creates both tables empty.
- The wire additions are optional, so a browser tab on the previous bundle still parses the aggregate.

## Tests and verification

- `test/storage-ledger.test.ts`: keys for every root in C1, including a path spelled through the configured root and through the resolved one; `fold` equals `measurementFrom`; adoption drift, including a unit a complete walk no longer finds counted against zero, forgotten and new units, top-level files kept with their gap in `keptDeltaBytes` when one grew after the walk passed it, a partial walk forgetting nothing, and both halves of C7.
- `test/storage-usage.test.ts`: with a fake store and clock, a restart answers `usage()` from the saved units before any walk (AC-7); the first walk after a restart is scheduled from the saved start, and with a recent record from walk-only mode the first walk runs 2 minutes after the flag turns on, including after a restart inside those 2 minutes when bookkeeping entries already exist (AC-7); over a simulated day with restarts the listing function is called only on schedule or on request (AC-2, the schedule part); after a walk during which nothing was touched the total equals the walk's, and after one during which a unit was touched the total equals the walk's total with that unit's walked figure replaced by its ledger value, with the row's `keptDeltaBytes` equal to that difference (AC-4); a partial walk does not lower a unit its errors name and counts it, and any unit it did not list, as kept; every walk appends a row, with the flag off too; the flag-off path never reads the store's units (AC-8, this phase's part).
- An upgrade test seeded with a database from before these tables (AC-9).
- A route test for `GET /api/storage/reconciles`, and a store test that the table keeps its newest 200 rows (AC-4).
- `test/storage-health-merge.test.ts`: the `updatedAt` tie-break. `test/storage-settings-panel.test.ts`: each wording.
- `e2e/specs/storage.spec.ts`: turn the flag on through `PUT /api/feature-flags`, run **Measure now**, see "Updated" and "Last checked against a full walk"; run it again and see "matched within"; call the fixture's `restart()`, reload, and see "As of" with the same total and no "Measuring". A flag spec: off shows "Measured", on shows "Updated", and the choice survives a reload.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, the focused tests, `npm run build`, `npm run smoke`, `npm run test:e2e`.

## Exit criteria

The tests above pass; with the flag off no behavior differs from `main` except the new rows and log lines; the pull request describes any deviation from this file.

## Handoff to later phases

Later phases may rely on: `storageUnitKey`, `StorageLedger` and `adopt` with C7; `slotBytes` answered from the ledger; the store and its cadence; the fields in C5 and their meanings; the row shape in C3; the 6-hour schedule in C10. They must not change a column, a field's shape or the flag's id.

## Audit record

- 2026-11-30: `tracking.restored` and `reconcile.nextDueAt` added to C5 so the "As of" and "Next full check" wording has a source; `plan.md` updated to match.
- 2026-11-30: checked against Phase 2 and Phase 3. Phase 2 writes `walk_ms`, `interval_ms`, `unit-walk` and `bookkeeping` entries into columns and values this phase already defines. Phase 3 writes `nextIntervalMs` into `detail_json` and changes only how `nextDueAt` is computed.
- 2026-12-03, GitHub Inspector on pull request #1958: adoption now counts a unit a complete walk no longer finds as drift; top-level files are kept units and their gap against the walk goes into `keptDeltaBytes`; an unseeded ledger has its own first-walk rule. The schema version was updated to what `main` holds.
