# Phase 4 · Missing checkout and archive recovery

**Entry** · Mission Control only. Planning pull request and Phase 3 merged. Read [the source](plan.md) and [index](phased-plan.md).

**Owns** · Resolve the two observed failure patterns without deleting files or claiming a lost report was published. Require the shared classifier, verified per-position results, review pause, confirmed owner dispatch and loss boundaries. No new force permission, automatic archive waiver, timer or broad Git maintenance.

## Implementation order

1. In `src/server/worktrees/cleanup-attention.ts` attach a typed recovery action to proven absent cases. In `src/shared/worktree-automatic-cleanup.ts`, routes and web API extend the existing review protocol with separate record repair and archive recovery capabilities. Bind each to its original generation and specific obligation. Never accept a force token for repair. Revalidate the same proofs under owner reservations. Do not classify a missing volume, partial Git list, unreadable parent or changed pool marker as verified absence.
2. In `operations.ts`, `manager.ts`, `orphan.ts` and `src/server/tasks.ts` reuse orphan evidence and conditional release for an absent pool slot. Check current task attempt, recorded lease, exact pool and slot version, checkout identity, terminal, check, transfer, grant and sibling references. A stale PID diagnostic alone proves nothing. Verify no active home or live claim and repeat path absence before accounting. Do not invent an empty directory to pass a scan. If a slot becomes present or safety is unknown, stop and refresh. Never enter the unregistered-directory deletion branch from repair.
3. Clear only the corresponding stale slot, lease and task position using owner compare-and-swap and existing transaction boundaries. Keep the task outcome and all unrelated checkouts. For a missing directory still registered, preview exact registration cleanup separately through `leftovers.ts` or refuse if it cannot be isolated. Verify each resulting reference. Persist interrupted accounting as uncertain for reconciliation. Never count metadata repair as reclaimed bytes.
4. In `src/server/archives/capture-store.ts`, `archives/manager.ts`, `scouts/capture-plan.ts` and `db.ts`, persist a source-unavailable reason against the failed capture operation and its immutable submission. Keep failed jobs and archive references durable independently of checkout metadata. An absent, unfulfilled source suppresses futile startup and retention attempts through the shared admission check, even after restart. Do not repurpose published, deleted or unknown legacy status values. Add a repeatable nullable migration and classify existing jobs from verified observations only. No migration-time publication or deletion.
5. Validate a recovered copy through the original capture rules. Use a daemon-controlled staging root associated with a single job. Accept explicit user-selected recovered files through a bounded import, never an arbitrary server root or a client-supplied checkout path. Check containment, no links, original relative names, required artifacts, sizes, provenance and existing digests. Reject ambiguity. Preserve the operator’s source. Before publication repeat job and episode checks, prevent overwriting an immutable archive and require a reviewed recovery action. Verify the published bundle before releasing the hold. If validation fails, retain the job, explain the failure and allow a new explicit attempt with corrected evidence. Never substitute a similarly named or partial archive.
6. In `WorktreeCleanupInboxCard.tsx` and `WorktreeSettingsPanel.tsx`, offer **Review record repair**, **Review archive recovery**, **Check again** and dismissal. Show the exact metadata affected, preserved obligations and “Record repaired. No files deleted.” Show **Source unavailable** when recovery has no verified copy. Explain that force cannot recreate missing files. Keep the archive recovery pointer visible in history after checkout repair. Document both runbooks and rollback in `docs/archives.md` and `docs/worktrees-and-checks.md`.

## Verification

Start with a failing focused regression. Use disposable temp roots, fake agents and fake Q&A, never operator data. Run from the repository root on Node 24 or newer.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/worktree-manager.test.ts test/worktree-inbox-cleanup.test.ts test/archive-store.test.ts test/archive-bundle.test.ts test/archive-http.test.ts test/archive-migration.test.ts test/task-worktree-retention-cleanup.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- e2e/specs/inbox-worktree-cleanup.spec.ts
node scripts/check-doc-links.mjs
```

Read `e2e/README.md` before extending that spec. Use role and label selectors, test desktop and narrow layouts and call `expectContentClearsBorder` on new modals. Capture gitignored proof for review. Keep whole-suite runs in CI. Follow the repository’s preview and release-card rules.

Recreate both records in isolated fixtures. Test mismatched leases, prior terminal identity, disappearing mount, path recreation, unrelated registrations, interrupted accounting and duplicate confirmation. For the scout prove no startup churn, source substitution, symlink escape, false success or lost job after dismissal. Verify valid recovery exactly once and preserve the original partial archive. In Playwright exercise each review, cancellation, failure, repair, history, restart and successful recovery. Assert no filesystem removal on metadata repair.

## Exit and handoff

Merge when an absent slot can be reconciled on proof, an unverifiable one remains blocked, and the scout either publishes its validated original submission or remains explicitly recoverable and quiet.

**Handoff** · Phase 5 consumes the source-unavailable hold, repair receipts and admission checks. It cannot retry publication or waive an archive obligation.

## Cross-phase audit

Reviewed phases 1 through 3. The repair view consumes the stable case even when no path exists. Only the reviewed metadata changes. It reuses the receipt, membership and review machinery without widening a force token. Recovery completion reclassifies only that obligation and does not reactivate a dismissed peer.
