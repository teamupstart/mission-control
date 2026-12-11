# Phase 2: Self-healing slots and proved check results

Source: `docs/plans/lease-owned-slot-state/plan.md` (approved revision 2). Index:
`docs/plans/lease-owned-slot-state/phased-plan.md`.

## Outcome

With **Lease-owned slot state** on, no native pool slot waits for a person:
- A slot that holds no lease and whose state cannot be proved is removed and replaced in the
  background, so launches never wait on it and quarantined slots stop piling up on disk.
- A Workflow check whose command exited is reported with its real result once its run is
  proved, even when handing its slot back fails. The hand-back problem becomes a pool finding
  and does not block the run.
- The only held slot is one whose finished task's archive could not be captured. It does not
  use pool capacity and retries on its own.

## Entry criteria

- Phase 1 has merged. This phase consumes `LEASE_OWNED_SLOT_STATE_FLAG_ID`,
  `deleteLeaseOutput` and `WorktreeSlotRow.preparedLayer`.

## Scope

- Automatic rebuild of quarantined, lease-free slots, including legacy and existing quarantines.
- Background provisioning of a warm replacement slot.
- Excluding quarantined slots from pool capacity.
- The pool rebuild notice in Settings > Worktrees.
- Post-command proof for checks and the non-blocking hand-back notice on the run's check row.
- Docs in `docs/worktrees-and-checks.md` (preview section from Phase 1) and the check-result
  rule in `docs/workflows.md` or wherever check verdicts are documented.

## Non-goals

- Changing how the prepared layer is computed or how lease output is deleted (Phase 1).
- Env files (Phase 3).
- Removing operator actions: **Destroy**, **Recover** and **Return** stay available.
- Rebuilding a slot that holds an active lease. An active lease is released only by its owner,
  as today.

## Repository findings

- Nothing destroys and recreates slots automatically today. The only automatic removal is
  `TaskManager.destroyTerminalQuarantines` (`src/server/tasks.ts`). It removes a quarantined slot
  whose task is terminal, after a full proof that includes `settleArchivesBeforeTeardown`, and it
  calls `worktrees.removeTerminalTaskSlot`. It is invoked from
  `src/server/task-worktree-retention.ts` on nudged and full passes.
- Operator Destroy runs `removeSlotWithPolicy` in `src/server/worktrees/manager.ts`, with
  `allowStaleLease`, `allowDirty`, `allowUnmerged` and `allowUnverifiable`. It checks owner
  references twice and occupancy last, marks `pruning`, removes the worktree and deletes the row.
  Orphaned slots use `removeOrphanLocked` with `removeTree`.
- **Ordinals are never reused.** `reserveNew` in `src/server/worktrees/store.ts` allocates past a
  high-water mark (`test/worktree-high-water.test.ts`). The source plan's "recreated at the same
  ordinal" is therefore replaced by "replaced by a new slot at the next ordinal". Removing the
  row frees its capacity.
- **Quarantined slots count toward `maxSlots`.** `reserveNew` counts every row in the pool.
- Maintenance runs `reconcile()` every `worktreeSweepIntervalMs` (default 300 s) through
  `startMaintenance` and `runMaintenance` in `manager.ts`. `reconcilePool` handles quarantined
  slots and logs non-recoverable ones as "needs operator action".
- `quarantine(...)` keeps the first reason, category and `quarantinedAt`. Categories are
  `observation`, `state` and `transition`; legacy rows may have `null`.
- Check settle (`src/server/workflows/check-runtime.ts`, `settle`) returns
  `{ ok: false, reason }` for a non-empty process group, a `lost` lease and a failed hand-back.
  The `cleanup.ok` branch then returns `infrastructure` with `cleanupFailed: true` and the
  "result is withheld" reason. `cleanupFailed` is also consumed in
  `src/server/workflows/coderabbit.ts`.
- **The pinned HEAD is verified only at grant**, twice (`acquireCandidate` final proof and
  `verifyHeadIs` in `check-lease.ts`). Nothing re-verifies it after the command.
- `check_cleanup_unresolved` is set by `blockedByUnresolvedLease` in
  `src/server/workflows/engine.ts`, only for infrastructure results whose lease is still live.
- No single signal records "completion archive not captured". The proof inside
  `destroyTerminalQuarantines` already requires `settleArchivesBeforeTeardown(...).ok`.

## Contracts this phase owns

1. **Rebuildable slot.** A slot is rebuildable when all of these hold:
   - the flag is on;
   - the slot is `quarantined` with no active lease, or has a stale lease that the existing
     Destroy preview would clear;
   - its process occupancy is proved empty;
   - it is not archive-held (contract 2).

   The category does not matter, including `null` legacy rows. Observation quarantines keep
   their existing automatic recovery first. One still quarantined 30 minutes after
   `quarantinedAt` becomes rebuildable.
2. **Archive-held slot.** A quarantined slot whose last owner is a task is rebuilt only through
   `destroyTerminalQuarantines`' existing proof, extended to run when the flag is on whatever the
   task's terminal reason. If that proof fails because archives cannot be settled, the slot is
   archive-held. A new nullable column `held_reason` (TEXT) records why.
3. **Capacity.** `reserveNew` counts only rows whose state is not `quarantined`. Quarantined
   slots are either about to be rebuilt or archive-held, and neither blocks a launch.
4. **Rebuild.** `WorktreeManager.rebuildSlot(slotId, finding)` removes the slot through
   `removeSlotWithPolicy` with `allowDirty`, `allowUnmerged`, `allowUnverifiable` and
   `allowStaleLease`. It uses `removeOrphanLocked` for an orphaned slot. It logs `"rebuilt"` with
   the finding, then provisions a replacement in the background. Provisioning acquires a manual
   lease for owner key `maintenance:replace:<poolId>` with `runClaim: true` and returns it at
   once through the ordinary release. The pool therefore regains a warm, available slot.
   Replacement is skipped when the pool is already at `maxSlots` of non-quarantined slots.
5. **Notice.** `WorktreeRepositoryView` gains `rebuildNotice: { count: number; since: number } |
   null`. It is set when a pool logged three or more rebuilds in the last 24 hours, and computed
   from the slot log.
6. **Proved check run.** After the supervisor reports the command finished, and before
   `settle`, the runtime proves four things:
   - the process group is empty (today's `emptiness`);
   - `verifyHeadIs(leasePath, pinnedSha)` succeeds;
   - the lease row is still `held` by this attempt;
   - `manager.lookupLease` still names this attempt's lease and path.

   If all hold, the run is **proved**. A proved run's settle failure no longer withholds the
   result. The result is the command's own, with
   `handBack: { ok: false, reason }` attached, and the lease stays live for the existing
   `reclaimLeaked` retries. An unproved run keeps today's withhold path unchanged.

## Implementation steps

1. Add `held_reason` with `addColumn` in `src/server/db.ts`. Parse it in `slotRow`, and add store
   writers `markArchiveHeld` and `clearArchiveHeld`.
2. Change the capacity count in `reserveNew` to exclude quarantined rows. Keep the over-capacity
   right-sizing in `manager.ts` and `operations.ts` consistent with the new count.
3. Implement `rebuildSlot`. Add a maintenance step after `reconcile()` in `runMaintenance`, gated
   on the flag. It finds rebuildable slots per pool and rebuilds them one at a time per pool,
   then provisions replacements. On the first pass after the flag turns on, every existing
   quarantined slot is considered, which deletes the old `.ignored-evidence` directories with
   the pool's batch pruning.
4. Extend `destroyTerminalQuarantines` (`src/server/tasks.ts`) eligibility under the flag, and
   record `held_reason` when `settleArchivesBeforeTeardown` refuses. Clear it on a later success.
5. Replace the "needs operator action" log in `reconcilePool` with the rebuild hand-off when the
   flag is on.
6. Compute `rebuildNotice` in the inventory (`src/server/worktrees/operations.ts`). Render it in
   `PoolRow` (`src/web/components/WorktreeSettingsPanel.tsx`) as a `role="status"` line, for
   example "3 slots rebuilt automatically in the last day". Render archive-held slots with their
   `held_reason`. Neither offers a required action.
7. In `check-runtime.ts`, add the post-command proof and the proved-run branch. Add `handBack`
   to the exited result type in `src/server/workflows/checks.ts`. Make sure
   `blockedByUnresolvedLease` is not reached for a proved run. Update `coderabbit.ts` so a
   proved run's findings are retained as complete.
8. Show a non-blocking note on the run's check row when `handBack` is present, for example
   "Passed. Its worktree is being cleaned up in the background." Find the check row renderer
   from `src/shared/workflow-lifecycle.ts` and the Runs UI.
9. Update the docs.

## Tests and verification

- Manager tests with real Git fixtures (`test/worktree-quarantine-recovery.test.ts` or a new
  `test/worktree-self-healing.test.ts`). They should prove:
  - each category, including `null`, is rebuilt with the flag on and left alone with it off;
  - an occupied slot waits;
  - a replacement is provisioned and becomes available;
  - capacity excludes quarantined rows;
  - an observation quarantine recovers before 30 minutes and is rebuilt after;
  - the notice appears after three rebuilds.
- `test/task-worktree-retention-observer.test.ts`: an archive refusal sets `held_reason` and
  keeps the slot; a later success rebuilds it.
- `test/workflow-check-runtime.test.ts`:
  - a proved run with a failing hand-back reports `exited 0` with `handBack`;
  - a moved HEAD, a lost lease or a live process keeps the withhold path;
  - the engine does not enter `check_cleanup_unresolved` for the proved run.
- e2e: extend `e2e/specs/settings-worktrees.spec.ts`. Seed rebuilds through the daemon
  fixtures and assert the pool notice text. Extend a workflow spec such as
  `e2e/specs/workflow-next-move.spec.ts` to assert the check row note on a proved run whose
  hand-back failed.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, the focused tests, then
  `npm run build` and `npm run test:e2e` for the touched specs.

## Merge and exit criteria

- Flag off: no behavior change.
- Flag on: acceptance criteria 2, 4 and 7 of the source plan hold.

## Downstream handoff

- Phase 4 makes this behavior the default. Phase 5 deletes the flag-off branches.
- Later phases must keep contracts 2, 3 and 6: the archive hold is the only hold, and a proved
  check run is never withheld.

## Cross-phase audit record

- Reconciled with Phase 1: rebuilds call Phase 1's lease-output deletion only through normal
  release when provisioning a replacement. They never recompute the layer.
- The source plan's "same ordinal" is superseded by never-reused ordinals (finding above). The
  index records this.
