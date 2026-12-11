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
   repository-relative paths, sorted, no trailing slash), exposed as
   `WorktreeSlotRow.preparedLayer: string[] | null`.
   - A layer path is usually one of Git's collapsed entries, such as `node_modules`. It can also
     sit deeper inside one, such as `.next/cache` inside an ignored `.next`, when it comes from
     a saved Preserved dependency path.
   - `null` means "unknown". Every ignored entry is then lease output, and the next lease runs its
     claim and records a fresh layer. The first lease after the flag is turned on therefore
     installs cold once per slot.
3. **How the layer is computed.** The steps run in this order in every lease:
   1. lease output is deleted;
   2. the layer is checked and, if needed, healed (step 6);
   3. Phase 3's env files are copied;
   4. the slot's ignored entries are listed (`before`);
   5. setup and the claim run;
   6. once both succeed, the ignored entries are listed again (`after`).

   Any layer path that the heal removes is therefore already gone from `before`. The new layer
   is `(previous layer that still exists) ∪ (after − before) ∪ (paths matching saved Preserved
   dependency paths)`, where the previous layer is the record as it stood after the heal.
   - Preserved globs are matched against the disk one segment at a time, reading only the
     directories each pattern names, and never walk any other subtree.
   - A claim that is skipped leaves the layer unchanged, apart from adding preserved paths.
   - Anything placed in the slot before the `before` listing, such as the env files Phase 3
     copies, is never part of the layer.
4. **Listing ignored entries.** One helper,
   `listIgnoredTopLevel(path): Promise<string[]>` in a new module
   `src/server/worktrees/lease-output.ts`, runs
   `git ls-files --others --ignored --exclude-standard --directory -z` in the slot through the
   isolated Git runner and returns collapsed entries without trailing slashes. "Top-level"
   means as Git collapses them; nested ignored directories such as `packages/a/node_modules`
   appear as their own entries.
5. **Deleting lease output.** `deleteLeaseOutput(path, layer): Promise<LeaseOutputResult>` in the
   same module. Each listed entry is handled in one of three ways:
   - **Kept** when it is a layer path or inside one.
   - **Descended into** when it is a proper ancestor of a layer path, such as `.next` when
     `.next/cache` is in the layer. Deletion then goes one directory level at a time along that
     path only: at each level, children that are neither on a layer path nor inside one are
     deleted, and the child on the path is descended into or kept. Nothing off a layer path is
     ever read.
   - **Deleted whole** otherwise, as lease output.

   Every entry or child about to be deleted is first checked with `lstat`. A different device
   from the slot's is a `state` failure and nothing is deleted. Otherwise it calls `removeTree`,
   and a symbolic link is removed as a link and never followed. A path being descended into must
   be a real directory, not a symbolic link; otherwise it is a `state` failure.

   Afterwards it lists again and fails with `observation` if any lease output remains. Result:
   `{ ok: true, deleted: number } | { ok: false, category: "state" | "observation", reason }`.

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
   - after `git.reset`, run `deleteLeaseOutput` with the recorded layer (an empty array when it
     is `null`);
   - run the layer check and heal of step 6;
   - leave the point where Phase 3 copies env files;
   - take the `before` listing;
   - run setup and the claim as today;
   - after both succeed, take the `after` listing and record the layer;
   - for a new slot, the same order starts right after `git worktree add`.
6. **Layer check, claim skip and self-healing.** With the flag on, the check runs before the
   `before` listing (contract 3), not inside the claim:
   - A layer with any recorded path missing (`lstat` per path, no walk) is healed. Every
     recorded layer path is removed with `removeTree` and the record is cleared, so `before` no
     longer contains them and the reinstall's output is recorded as new layer.
   - `claimDependencies` then skips the claim only when the fingerprint matches and
     `preparedLayer` is not `null`.
   - When the claim fails, the same removal and clearing run after it. The lease is granted with
     today's claim warning and the next lease installs from scratch.
   - A failed claim never quarantines the slot.
7. **Archive.** With the flag on, a native slot's task completion archive covers tracked and
   untracked work as today and never ignored files. `retainedArchiveDependencies`
   (`native-lease-return.ts`) and `manager.retentionReturnTarget` exempt untracked dependency
   paths only for the sweep. With the new flag on they return no exemptions, so every untracked,
   non-ignored path is archived before the legacy reset's clean step removes it.
8. **Rebuild layer.** Add an action `rebuildLayer` for an `available` slot with no lease to the
   existing preview/execute flow in `src/server/worktrees/operations.ts`. Under the slot lock it
   checks occupancy, removes the layer paths and clears the record. Show a **Rebuild layer**
   button on `SlotCard` in `src/web/components/WorktreeSettingsPanel.tsx` only while
   `useFeatureFlag(LEASE_OWNED_SLOT_STATE_FLAG_ID)` is true. Include the layer's paths
   in `NativeWorktreeSlotView` (`src/shared/worktrees.ts`) so the card can list them.
9. **Docs.** Document the flag and the new return behavior. Leave the existing sweep sections
   in place, marked as the behavior when the flag is off.

## Tests and verification

- New `test/worktree-lease-output.test.ts` using real Git fixtures from `tempDir`. It should prove:
  - an ignored `.yarn`, `dist` and a nested `pkg/node_modules` are deleted;
  - layer paths and their contents survive;
  - with `.next/cache` in the layer while Git lists the whole `.next`, `.next/cache` and its
    contents survive and `.next/server` is deleted;
  - a symlink entry pointing outside the slot is removed as a link and its target survives;
  - a symbolic link standing where a layer path's ancestor directory should be is a `state`
    failure with nothing deleted;
  - a mount on another device is a `state` failure with nothing deleted;
  - a 150,000-file ignored tree is deleted without an observation error.
- Extend `test/worktree-manager.test.ts` or `test/workflow-check-claims.test.ts`:
  - with the flag on, a check lease whose command creates a large `node_modules` plus `.yarn`
    returns available twice in a row with no quarantine;
  - a matching fingerprint skips the claim;
  - a deleted layer path forces a reinstall, and after the heal the recorded layer again
    contains the reinstalled `node_modules` and every other path the claim produced;
  - a `null` record deletes every ignored entry, runs the claim and records a fresh layer;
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
- Phase 3 copies env files after `deleteLeaseOutput` and the layer heal, and before the `before`
  listing, so they are never recorded as layer.
- Phase 5 deletes the sweep path that this phase leaves in place for flag-off operation, and the
  web gate and flag-off e2e assertion around **Rebuild layer**.

## Cross-phase audit record

- Written first. Contract 3 was made diff-based so that Phase 3's env files cannot enter the
  layer without Phase 3 needing a hook here.
- Corrected during drafting: an early draft forced `ignoredSweepMode()` off. That would have also
  disabled the disposable-checkout sweep in `src/server/tasks.ts`. The flag now gates only
  `WorktreeManager.sweepPolicy()`, the check-input scan and the native archive exemptions.
- Checked against Phase 2: Phase 2 turns this phase's quarantines into rebuilds and never
  recomputes the layer.
- Review round 1 (PR #2112, two findings):
  - **Preserved paths inside collapsed entries.** A preserved path inside an entry Git collapses,
    such as `.next/cache` inside `.next`, was deleted with that entry. Contract 2 now allows
    deeper layer paths, and contract 5 descends along them.
  - **Heal order.** A heal ran after the `before` listing, which dropped reinstalled paths from
    the recorded layer. Contract 3 now fixes the order: delete, heal, env files, `before`, setup
    and claim, `after`.
  - Phase 3's insertion point is unchanged: after `deleteLeaseOutput` and the heal, before
    `before`.
