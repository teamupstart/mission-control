# Phase 1: Lease-owned return behind a preview flag

Source: `docs/plans/lease-owned-slot-state/plan.md` (approved revision 2). Index:
`docs/plans/lease-owned-slot-state/phased-plan.md`.

## Outcome

With the new **Lease-owned slot state** preview flag on, a native pool slot keeps only its
**prepared layer** between leases. Every other top-level ignored entry is deleted when a lease
returns, and again before a reused slot is reset for a new lease. No per-file walk runs, so a
check that recreates a 141,000-file `node_modules` or a `.yarn` cache returns its slot without
hitting an observation budget. The layer repairs itself when its install fails or its record
disagrees with the disk. With the flag off, behavior is exactly today's.

## Entry criteria

- The plan PR that adds `docs/plans/lease-owned-slot-state/` has merged.
- No phase dependency.

## Scope

- The feature flag and its precedence over **Sweep ignored worktree files**.
- The persisted prepared-layer record and how it is computed.
- Whole-entry deletion of lease output on native return and reused-slot acquisition, for task,
  manual and check owners.
- Skipping the legacy Go scan for check acquisition while the flag is on.
- Layer self-healing on claim failure or a missing layer entry.
- **Rebuild layer** for an idle slot in Settings > Worktrees.
- Docs: a "Lease-owned slot state (preview)" section in `docs/worktrees-and-checks.md` and a row
  in the shipped-flags table of `docs/feature-flags.md`.

## Non-goals

- Automatic destroy and recreate of quarantined slots, and the check-result change (Phase 2).
  In this phase a failure in the new path still quarantines through today's categories.
- Copying `.env` files (Phase 3).
- Removing the per-file sweep, the Go scan or their tests (Phase 5).
- Disposable Git-provider checkouts (`preserveDisposableIgnored` in `src/server/tasks.ts`). They
  are removed whole at their retention deadline and stay unchanged.

## Repository findings

- The current reset never deletes ignored files. Both `cleanSelectivePaths`
  (`src/server/worktrees/git.ts`, `git clean -fd -- <paths>`) and the legacy
  `resetWorktreeToCommit` (`src/server/git/ensemble-snapshot.ts`, `reset --hard` plus
  `git clean -fd`) run without `-x`. `inspect` reads `status --untracked-files=all` without
  `--ignored`, so ignored files never make a slot dirty. Deleting lease output is therefore a new
  step, not a flag on clean.
- `sweepPolicy()` in `src/server/worktrees/manager.ts` returns `undefined` when the sweep mode is
  off, and every native sweep call site already treats `undefined` as "use the legacy reset".
  The new flag can reuse that branch by making `sweepPolicy()` return `undefined` whenever the
  new flag is on. `ignoredSweepMode()` is also read by `src/server/tasks.ts` for disposable
  checkouts and by `operations.ts` for legacy Go-quarantine recovery, so it is left as is.
- With the sweep policy off and an owner of kind `check`, acquisition calls
  `inspectPooledCheckInputs` (the Go scan). That call must be skipped when the new flag is on.
- Return order lives in `releaseLocked` and `finishReturning`, and reused-slot acquisition in
  `acquireCandidate`, all in `manager.ts`. Setup runs in `acquireCandidate` (`runSetup`), then
  `claimDependencies`, then the final `git.inspect`, then `finalizeLease`.
- The claim skip rule in `claimDependencies` compares `depsFingerprint`. When `preservePaths` is
  defined it also compares `installedRootFingerprint` from `ignored-sweep.ts`. With the new flag
  on, the layer record replaces that second comparison.
- `removeTree` (`src/server/util/remove-tree.ts`) is already used by `manager.ts`. It runs
  `/bin/rm -rf` in a child process because Electron's `fs` cannot delete `.asar` files.
- Slot columns are declared in `src/server/worktrees/store.ts` (`WorktreeSlotRow`, `slotRow`)
  with `addColumn` migrations in `src/server/db.ts` near the other `deps_*` columns.
- Feature flags are declared in `src/shared/feature-flag-registry.ts` and read on the daemon with
  `featureEnabled(id)` from `src/server/feature-flags/index.ts`. The current sweep flag is
  `POOLED_SWEEP_FLAG_ID = "pooled-ignored-sweep"` (default-on), read through `ignoredSweepMode()`
  in `src/server/worktrees/native-lease-return.ts`.

## Contracts this phase owns

Later phases rely on these and must not change them.

1. **Flag.** `LEASE_OWNED_SLOT_STATE_FLAG_ID = "lease-owned-slot-state"`, label
   "Lease-owned slot state", stage `preview`. The daemon reads it with
   `featureEnabled(...)` at the start of each acquire, return and reconcile operation, never
   cached across operations. When it is on, it takes precedence over `pooled-ignored-sweep`: the
   sweep, its evidence batches, its report-only mode and the Go scan do not run on native slots.
2. **Layer record.** A nullable slot column `prepared_layer` (TEXT, JSON array of
   repository-relative top-level paths, sorted, no trailing slash), exposed as
   `WorktreeSlotRow.preparedLayer: string[] | null`. `null` means "unknown": the next lease runs
   its claim and records a fresh layer.
3. **How the layer is computed.** Immediately before setup and the claim run in a lease, list the
   slot's ignored entries (`before`). Immediately after both succeed, list them again
   (`after`). The new layer is `(previous layer that still exists) ∪ (after − before) ∪
   (entries matching saved Preserved dependency paths)`. A claim that is skipped leaves the layer
   unchanged. Anything placed in the slot before the `before` listing, such as the env files
   Phase 3 copies, is never part of the layer.
4. **Listing ignored entries.** One helper,
   `listIgnoredTopLevel(path): Promise<string[]>` in a new module
   `src/server/worktrees/lease-output.ts`, runs
   `git ls-files --others --ignored --exclude-standard --directory -z` in the slot through the
   isolated Git runner and returns collapsed entries without trailing slashes. "Top-level"
   means as Git collapses them; nested ignored directories such as `packages/a/node_modules`
   appear as their own entries.
5. **Deleting lease output.** `deleteLeaseOutput(path, layer): Promise<LeaseOutputResult>` in the
   same module. An entry is lease output when it is neither a layer path nor inside one. For each
   entry it checks `lstat(entry).dev` equals the slot's device (a different device is a `state`
   failure and nothing is deleted), then calls `removeTree`. It lists again afterwards and fails
   with `observation` if any lease output remains. Result:
   `{ ok: true, deleted: number } | { ok: false, category: "state" | "observation", reason }`.
   It never descends into an entry. A symbolic link is removed as a link.

## Implementation steps

1. **Flag.** Add the constant and a `preview` entry to `FEATURE_FLAGS` in
   `src/shared/feature-flag-registry.ts`, with a `sessionSetting` string such as
   "Deletes ignored files a lease leaves in pool slots." Add a helper
   `leaseOwnedSlotState(): boolean` next to `ignoredSweepMode()` in `native-lease-return.ts`.
   Do **not** change `ignoredSweepMode()` itself: `src/server/tasks.ts` also reads it for
   disposable Git checkouts (`captureIgnored`, `preserveDisposableIgnored`), which this phase
   leaves unchanged. Instead make `WorktreeManager.sweepPolicy()` return `undefined` when the new
   flag is on, and gate the check-input scan and `retentionReturnTarget` on the new helper.
2. **Persistence.** Add the `prepared_layer` column with `addColumn` beside the `deps_*`
   migrations in `src/server/db.ts`. Parse it in `slotRow` (invalid JSON parses as `null`). Add
   store writers `recordPreparedLayer(slotId, version, layer)` and
   `clearPreparedLayer(slotId, version)`, the second also invalidating the claim fingerprint.
3. **Lease output module.** Create `src/server/worktrees/lease-output.ts` with
   `listIgnoredTopLevel` and `deleteLeaseOutput` as specified.
4. **Return.** In `releaseLocked`, when the flag is on and after the existing occupancy, identity
   and archive steps, run the legacy reset path (`sweepPolicy()` is already `undefined`), then
   `deleteLeaseOutput(slot.path, slot.preparedLayer ?? [])` before `finishReturning` publishes
   the slot as available. Map a failure to today's quarantine categories through
   `quarantine(...)`. Apply the same step in `resumeReturning`.
5. **Acquire.** In `acquireCandidate`, for a reused slot with the flag on:
   - skip the pre-reset sweep and the check-input scan;
   - after `git.reset`, run `deleteLeaseOutput` with the recorded layer, then take the `before`
     listing;
   - run setup and the claim as today;
   - after both succeed, take the `after` listing and record the layer;
   - for a new slot, `before` is taken right after `git worktree add`.
6. **Claim skip and self-healing.** In `claimDependencies` with the flag on, skip the claim only
   when the fingerprint matches, `preparedLayer` is not `null` and every layer path still
   exists (`lstat` per top-level path; no walk). Otherwise, and whenever the claim fails,
   remove every recorded layer path with `removeTree`, clear the record, and let this lease's
   claim run (on failure the lease is granted with today's claim warning). A failed claim
   never quarantines the slot.
7. **Archive.** With the flag on, a native slot's task completion archive covers tracked and
   untracked work as today and never ignored files. `retainedArchiveDependencies`
   (`native-lease-return.ts`) and `manager.retentionReturnTarget` exempt untracked dependency
   paths only for the sweep. With the new flag on they return no exemptions, so every untracked,
   non-ignored path is archived before the legacy reset's clean step removes it.
8. **Rebuild layer.** Add an action `rebuildLayer` for an `available` slot with no lease to the
   existing preview/execute flow in `src/server/worktrees/operations.ts`. Under the slot lock it
   checks occupancy, removes the layer paths and clears the record. Show a **Rebuild layer**
   button on `SlotCard` in `src/web/components/WorktreeSettingsPanel.tsx` only while
   `useFeatureFlag(LEASE_OWNED_SLOT_STATE_FLAG_ID)` is true. Include the layer's top-level paths
   in `NativeWorktreeSlotView` (`src/shared/worktrees.ts`) so the card can list them.
9. **Docs.** Document the flag and the new return behavior. Leave the existing sweep sections
   in place, marked as the behavior when the flag is off.

## Tests and verification

- New `test/worktree-lease-output.test.ts` using real Git fixtures from `tempDir`. It should prove:
  - an ignored `.yarn`, `dist` and a nested `pkg/node_modules` are deleted;
  - layer paths and their contents survive;
  - a symlink entry pointing outside the slot is removed as a link and its target survives;
  - a mount on another device is a `state` failure with nothing deleted;
  - a 150,000-file ignored tree is deleted without an observation error.
- Extend `test/worktree-manager.test.ts` or `test/workflow-check-claims.test.ts`:
  - with the flag on, a check lease whose command creates a large `node_modules` plus `.yarn`
    returns available twice in a row with no quarantine;
  - a matching fingerprint skips the claim;
  - a deleted layer path forces a reinstall;
  - a failing claim clears the layer and does not quarantine;
  - with the flag off, existing sweep tests still pass unchanged.
- `test/feature-flags.test.ts` passes with the new definition.
- An e2e spec under `e2e/specs/`, for example in `settings-worktrees.spec.ts`. It turns the flag
  on through `PUT /api/feature-flags`, acquires a manual lease, and asserts the slot card shows
  its layer and a **Rebuild layer** button that empties the list. It also asserts the button is
  absent with the flag off.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, the focused tests, then
  `npm run build` and `npm run test:e2e` for the spec.

## Merge and exit criteria

- Flag off: no behavior change, all existing worktree tests pass.
- Flag on: acceptance criteria 1, 3 and 5 of the source plan hold for native slots.
- The layer record and `lease-output.ts` contracts exist as specified.

## Downstream handoff

- Phase 2 calls `deleteLeaseOutput` and reads `preparedLayer`, and turns this phase's quarantines
  into rebuilds. It must not change how the layer is computed.
- Phase 3 copies env files after `deleteLeaseOutput` and before the `before` listing, so they
  are never recorded as layer.
- Phase 5 deletes the sweep path that this phase leaves in place for flag-off operation.

## Cross-phase audit record

- Written first. Contract 3 was made diff-based so that Phase 3's env files cannot enter the
  layer without Phase 3 needing a hook here.
- Corrected during drafting: an early draft forced `ignoredSweepMode()` off. That would have also
  disabled the disposable-checkout sweep in `src/server/tasks.ts`. The flag now gates only
  `WorktreeManager.sweepPolicy()`, the check-input scan and the native archive exemptions.
- Checked against Phase 2: Phase 2 turns this phase's quarantines into rebuilds and never
  recomputes the layer.
