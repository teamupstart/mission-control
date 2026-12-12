# Phase 5: Retire the per-file sweep, the Go scan and both flags

Source: `docs/plans/lease-owned-slot-state/plan.md` (approved revision 2). Index:
`docs/plans/lease-owned-slot-state/phased-plan.md`.

## Outcome

Lease-owned slot state is the only behavior. The per-file ignored sweep, its observation budget,
its evidence batches, the legacy Go scan and its shipped-package allowlists are gone. No
dependency package can ever again require an allowlist or marker entry.

## Entry criteria

- Phase 4 has merged and shipped in a release.
- The task is scheduled disabled and is enabled by the operator after default-on has run without
  regressions.

## Scope

- **Retire both flags.** Remove the definitions of `lease-owned-slot-state` and
  `pooled-ignored-sweep` and append both ids to `RETIRED_FEATURE_FLAG_IDS` in
  `src/shared/feature-flag-registry.ts`.
- **Remove flag-off branches** in `src/server/worktrees/manager.ts`, `git.ts`,
  `native-lease-return.ts` and `operations.ts`.
- **Remove the web gates.** In `src/web/components/WorktreeSettingsPanel.tsx`, drop the
  `useFeatureFlag(LEASE_OWNED_SLOT_STATE_FLAG_ID)` gate so `SlotCard` always shows the layer and
  **Rebuild layer**. Remove any gate Phase 2 put around the `PoolRow` rebuild notice or the
  archive-held slot text, and around the check row note.
- **Update the e2e specs.** Remove the flag toggles (`PUT /api/feature-flags`) that Phases 1 to 3
  added to `e2e/specs/settings-worktrees.spec.ts` and any other spec. Delete Phase 1's assertion
  that **Rebuild layer** is absent with the flag off, and keep the assertions that it is present
  and works.
- **Delete files:**
  - `src/server/worktrees/check-inputs.ts`;
  - `src/server/worktrees/pooled-check-walk-worker.mjs` and its build or package entries;
  - the shipped-package Go allowlist data;
  - every part of `src/server/worktrees/ignored-sweep.ts` that native slots used.
- **Remove legacy recovery.** Delete the retired Go-quarantine recovery (`legacyGoQuarantine` and
  `quarantineAutoRecoverable`'s Go branch in `store.ts`) and the sweep-only slot columns'
  writers.
- **Delete or rewrite tests:** `test/worktree-ignored-sweep.test.ts`,
  `test/worktree-check-inputs.test.ts`, and the sweep cases in
  `test/workflow-check-claims.test.ts`, `test/managed-return.test.ts` and other files.
- **Docs.** Rewrite the "Ignored file sweep" section of `docs/worktrees-and-checks.md` as the
  lease-owned model, and update `docs/feature-flags.md`.

## Non-goals

- Disposable Git-provider checkouts. If `preserveDisposableIgnored` is still used by
  `src/server/tasks.ts`, move it and only the helpers it needs into its own module, such as
  `src/server/worktrees/disposable-ignored.ts`, instead of deleting it. Its gate stops depending
  on the retired flag and becomes always on, matching today's default.
- Dropping database columns. Columns such as `returned_install_proof`, `setup_stale` and
  `return_cleanup_ignored` stay in the schema for existing databases. Only their readers and
  writers go.

## Repository findings

- About 1,080 lines in `ignored-sweep.ts`, 428 in `check-inputs.ts` and 568 in
  `pooled-check-walk-worker.mjs` become dead. So do about 300 sweep-specific lines in `manager.ts`
  and 170 in `git.ts`.
- Sweep tests total several thousand lines. `test/worktree-ignored-sweep.test.ts` alone is about
  2,865.
- Follow the `code-removal` discipline: prove each symbol unused with a search, remove it with
  its tests, and keep the suite green at every commit.

## Implementation steps

1. Retire both flags in the registry and fix compile errors by removing each gate's off branch.
2. Delete the Go scan, its worker and its data, including any `package.json` or
   `electron-builder.yml` file entries that ship the worker. Touch `electron-builder.yml` only
   for that entry.
3. Delete the native sweep code paths and relocate `preserveDisposableIgnored` if it is still
   used.
4. Remove the tests for deleted behavior, and keep or port tests that cover still-live behavior.
5. Rewrite the docs.

## Tests and verification

- Run `npm test`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`,
  `npm run smoke` and `npm run test:e2e`.
- Show by search that no references remain to `sweepIgnored`, `inspectPooledCheckInputs`,
  `POOLED_SWEEP_FLAG_ID` or `LEASE_OWNED_SLOT_STATE_FLAG_ID`.

## Merge and exit criteria

- The full suite and e2e pass with no flag involved.
- The source plan's acceptance criteria hold.

## Downstream handoff

None. This is the last phase.

## Cross-phase audit record

- Checked against Phases 1 to 3: their contracts (`lease-output.ts`, `lease-env.ts`,
  `preparedLayer`, `held_reason`, proved check runs) survive retirement unchanged. Only the flag
  checks around them are removed.
- Review round 1 (PR #2112): the scope omitted the web-side gate and the e2e flag toggles, so
  the verification search for `LEASE_OWNED_SLOT_STATE_FLAG_ID` could not pass. Both are now in
  scope.
