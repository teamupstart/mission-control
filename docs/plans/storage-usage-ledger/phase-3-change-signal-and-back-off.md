# Phase 3: Change signal, reconcile back-off and telemetry

Part of `docs/plans/storage-usage-ledger/plan.md`. Contracts C1 to C11 are in `docs/plans/storage-usage-ledger/phased-plan.md`.

## Outcome

With the flag on, on macOS, the daemon learns which units were written to from file-change events, without reading the tree. Between reconciles a checkout nothing touched is not re-sized, an install or build is sized minutes after it ends, and the updater's directories are covered. Because the ledger is then kept current by events, the full walk backs off from every 6 hours to every 12 and then 24 while recorded drift stays small. Each reconcile is also captured as a telemetry event when telemetry is enabled.

## Entry criteria

- Phase 2 is merged.

## Scope

- The watch worker, its build entry and its supervisor.
- Event-driven `change` requests, the quiet and burst rules, and the 60-minute cap where the watcher is live.
- The real watcher states (`live`, `unavailable`) in `tracking.watcher`, and the unavailable wording.
- The reconcile interval of 6, 12 and 24 hours (C10).
- The `mission.storage.reconciled` telemetry event.
- `MISSION_STORAGE_WATCH` (C11).

Non-goals: a native FSEvents binding, replay of events missed while the daemon was down, any change to the rotation where the watcher is not live, the follow-up issue on clone-aware bytes, and the flag's default-on stage.

## Repository findings

- Worker threads follow one pattern: a `.mjs` beside its owner, started with `new Worker(new URL("./name.mjs", import.meta.url), { workerData, execArgv: [] })` (see `src/server/loop-watchdog.ts`), and bundled by its own esbuild script chained from `build:server` in `package.json` (`build:loop-watchdog`).
- `fs.watch(dir, { recursive: true })` is already used, best-effort, in `src/server/archives/reconciler.ts`. On macOS it is one FSEvents stream. On Linux, Node builds it by walking the tree, so the daemon must not start it there by default.
- Measured for the source plan: watching the real state directory took 0.32 ms to set up; a worker attributed 20,202 events from 20,001 written files to the right unit.
- Telemetry: events are defined with `defineEvent` in `src/shared/telemetry-catalog.ts` and captured in `src/server/telemetry/diagnostics.ts` behind `getTelemetryConfig().enabled`; `mission.daemon.loop_stall` in the `daemon_lifecycle` group is the model. `test/telemetry-contract.test.ts` checks the catalog; `docs/observability.md` lists daemon diagnostics.

## Implementation steps

Every step applies with the flag on, except the telemetry event in step 6, which is captured for flag-off walks too (C6).

1. **Worker.** Add `src/server/storage-watch-worker.mjs`. It receives the resolved state directory in `workerData`, imports `storageUnitKey` from `./storage-unit-key.ts` (C1), calls `fs.watch(root, { recursive: true })`, maps each event's path to a unit key with that function, counts events per key, and every 5 seconds posts `{ type: "events", units: [[key, count], ...] }` when the map is not empty. It posts `{ type: "ready" }` once watching, and exits on a watch error. It ignores the three live database files. It has no platform check of its own. Add `build:storage-watch` to `package.json` and chain it from `build:server`.
2. **Mode.** A pure `watcherModeFor(platform, env)` returns `start`, `unsupported` or `disabled`: `MISSION_STORAGE_WATCH=on` is `start` and `off` is `disabled` on any platform; otherwise `darwin` is `start` and every other platform is `unsupported`.
3. **Supervisor.** Add `src/server/storage-watch.ts`: starts the worker when the flag is on and the mode is `start`, reports `live` after `ready`, `unavailable` after an exit or error, restarts it with a doubling delay from 5 seconds to 5 minutes, and stops it when the flag turns off or the daemon stops. The state is `unavailable` for the mode `unsupported`, and `off` for the mode `disabled` or the flag off, as C5 defines them. The monitor reports this as `tracking.watcher` and writes it into each reconcile's `detail_json`.
4. **Dirty rules.** While the watcher is `live`, the monitor stops the rotation's requests and instead keeps, per unit, the event count since its last walk and the times of its first and latest event. A dirty unit gets a `change` request when 30 seconds have passed with no new events, or 2 minutes after it first became dirty, whichever comes first, and not sooner than its `intervalMs`. The doubling rule from Phase 2 applies with a cap of 60 minutes instead of 15; 1,000 or more events since the last walk reset the interval to 2 minutes; the near-threshold rule is unchanged. These durations are divided by `MISSION_STORAGE_PACE_DIVISOR` like Phase 2's; the worker's 5-second posting period is not. Events whose key is a container (C1) are ignored. An event for a top-level file sets its entry from one asynchronous `lstat`, and Phase 2's minute check of top-level entries keeps running. When the watcher stops being `live`, the rotation resumes at once and every leased unit is treated as due.
5. **Back-off.** Implement the varying half of C10. After a reconcile with `outcome: "complete"`, absolute drift under 1 GiB and under 1% of the total, and the watcher `live` for the whole period since the previous reconcile (the supervisor records whether it left `live`), `nextIntervalMs` doubles: 6, 12, then 24 hours. Any other reconcile sets it to 6 hours. At startup the interval is 6 hours whatever was saved, measured from the newest reconcile's start, and the first reconcile after a restart does not double it, because the record of the watcher staying `live` does not cover the time the daemon was down. Without a live watcher it stays at 6 hours. `reconcile.nextDueAt` follows.
6. **Telemetry.** Define `mission.storage.reconciled`, version 1, in the `daemon_lifecycle` group with priority `diagnostic`, and capture it once per `storage_reconciles` row when telemetry is enabled, flag on or off. Facts, all bounded: `duration_ms`, `drift_bp` (absolute drift over the total in basis points, capped at 10000, null when the row has no drift figures), `units`, `units_kept`, `unit_walks`, `unit_walk_ms`, `watcher` (`live`, `unavailable`, `off`), `trigger`, `outcome`, `interval_h` (6, 12 or 24). No path, no byte total.
7. **Dashboard.** In `MeasureLine`, when `tracking.watcher` is `unavailable`: "File-change tracking is unavailable on this system, so sizes inside running checkouts refresh every 15 minutes." The "Next full check" wording from Phase 1 now shows the backed-off time with no change to the component.
8. **Documentation.** `docs/storage.md` (the change signal, what it cannot see, the back-off rule and its resets), `docs/configuration.md` (`MISSION_STORAGE_WATCH`), `docs/observability.md` (the event and its facts).

## Data and compatibility

- Writes: `interval_ms` on `storage_units`; `nextIntervalMs` and the watcher state inside `storage_reconciles.detail_json`; one `telemetry_journal` row per reconcile when telemetry is enabled. No new column or table. One new build output, `dist/server/storage-watch-worker.mjs`, from a new `build:storage-watch` script in `package.json`.
- Event counts, dirty times and the supervisor's record of whether the watcher left `live` are memory only. After a restart every leased unit is treated as due, which is what Phase 2's startup already does.
- The telemetry event's name and facts are a persisted contract from the moment this phase merges; later changes need a new version.

## Tests and verification

- `test/storage-watch-worker.test.ts`: start the real worker on a temp directory from `test/temp-root.mjs`, create two unit-shaped directories before starting the worker, wait for `ready`, write files into them, and assert the posted counts by key. It runs on every platform the suite runs on and is never skipped; on Linux it uses Node's own recursive watch of that small directory.
- `test/storage-watch.test.ts`: `watcherModeFor` for each platform and override; the supervisor's three states and restart delay with a fake worker.
- `test/storage-usage.test.ts` with a fake watcher and clock: the quiet rule, the 2-minute rule, the burst reset, the 60-minute cap, no walk for a unit with no events, the rotation resuming when the watcher drops (AC-3); back-off through 6, 12 and 24 hours and each reset, including a restart; a full walk still runs only on schedule or request (AC-2, the events and back-off part).
- `test/telemetry-contract.test.ts` passes with the new event; a capture test asserts the facts and that nothing is captured with telemetry disabled.
- `e2e/specs/storage.spec.ts`, flag on, the fixture daemon started with `MISSION_STORAGE_WATCH=on` and `MISSION_STORAGE_PACE_DIVISOR=60`: writing files into a leased fixture slot raises the Overview total without **Measure again**. The rotation path is already covered by Phase 2's spec, which must still pass with this phase's default mode on the platform the suite runs on. In the default mode the same spec asserts the file-change wording is present on Linux, where the watcher is not started and the state is `unavailable`, and absent on macOS, where it is `live`; neither branch skips. A rendering test also pins that `off` shows no such wording.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, the focused tests, `npm run build`, `npm run smoke`, `npm run test:e2e`.

What these tests do not prove: CI runs on Linux, so the FSEvents stream itself is exercised only when the suite runs on macOS. Run `npm test` and the storage spec on a macOS machine before requesting review, and say so in the pull request.

## Exit criteria

The tests above pass; `dist/server/storage-watch-worker.mjs` is produced by `npm run build`; with the flag off, or a mode other than `start`, no worker thread exists; the pull request describes any deviation from this file.

## Handoff

Nothing later depends on this phase. The operator reads `GET /api/storage/reconciles` on a real machine before starting the flag's default-on stage.

## Audit record

- 2026-11-30: the worker carries no platform check so one test covers it on Linux and macOS; the platform decision lives in `watcherModeFor`.
- 2026-11-30: checked against Phase 1 (C5 shapes and C10 unchanged; only `nextDueAt`'s value varies) and Phase 2 (the queue API is unchanged; this phase swaps the producer of `change` requests while the watcher is live and keeps the rotation otherwise).
