# Phase 5 · Bounded ordinary retries and first-failure status

**Entry** · Mission Control only. Planning pull request and Phase 4 merged. Read [the source](plan.md) and [index](phased-plan.md).

**Owns** · Give temporary ordinary failures two visible, interruptible retries without duplicate alerts or automatic force. Consume the receipt ledger, current generation, force review lifecycle and unavailable-source hold. Never replay force, retry archive publication here or change unrelated retention schedules.

## Implementation order

1. In `src/server/db.ts`, extend the operation ledger with a daemon-only, idempotent migration for retry sequence, original failure time, attempts consumed, due time, owner claim, pause and stop reason. Key active ownership by physical target and generation. Existing receipts and sweep counts start with no pending retry. Exclude pending and uncertain attempts from trimming. Extend `src/shared/worktree-automatic-cleanup.ts` with optional retry state and typed dispositions. Old readers keep a valid sweep. Disable new scheduling when either live gate is off.
2. In `src/server/worktrees/inbox-cleanup.ts`, classify typed ordinary outcomes when writing the first failure. Schedule only verified no-change temporary contention, a transient Git lock or no-effect timeout. Unknown outcome needs reconciliation. Known use, unknown occupancy, changed files, permanent refusal, missing evidence, permission failure, policy and archive holds stop here. Never derive consent from error text. Keep force, repair and archive operation types outside retry eligibility at both persistence and execution.
3. Use the existing daemon scheduling path in `src/server/task-worktree-retention.ts` to wake the shared admission owner at the earliest due time. Attach one due-time wakeup to its serialized loop so the normal observation cadence cannot delay short retries indefinitely. Coordinate with `worktrees/automatic-cleanup-daemon.ts`, `automatic-cleanup.ts`, Settings and `archives/manager.ts` before any overlapping work. Preserve the separate scope of unattended retention and the Phase 4 hold. Never start another cleanup from the same observation. Prevent a task-wide background operation from reaching a paused sibling. Foreman has no database role.
4. Persist deadlines at 30 seconds and two minutes from the first failure. Before each attempt atomically claim the still-current generation and budget, recheck current selection evidence and every ordinary guard through Phase 2, and record the result under the parent operation. Recover persisted deadlines after restart without resetting counts. Reconcile interrupted claims before scheduling. Never replay an uncertain action or burst through missed deadlines. One late wake may run at most one attempt per target. If both deadlines have passed, expire the earlier slot. Stop on success, exhaustion, replacement, dismissal, **Stop retries** or feature shutdown. Do not rearm on reopen or a scan. After exhaustion require a deliberate new ordinary request.
5. Integrate the Phase 3 review pause before exposing a token. Wait for running actions to settle. Cancel or expiry restores only previously scheduled ordinary attempts still safe and current. Newer pauses or stops win over stale cancels. Confirmation cancels pending retries for the reviewed targets, including skipped ones. A failure, crash or expired force request never starts a retry. Dismissal stops future attempts only. Let an already started action report its result.
6. In `src/server/routes.ts` and `src/web/lib/api.ts` implement scoped **Retry now** and **Stop retries** against the current receipt and generation. Use strict loopback schemas and idempotent request handling. An immediate retry consumes one scheduled attempt under the same claim, even when a timer fires concurrently. Return current status on a stale or duplicate call. **Check again** only refreshes evidence.
7. In `WorktreeCleanupInboxCard.tsx` and Worktrees history, show last result, reason, remaining attempts, proposed next time and controls immediately beside **Force remove selected…** on the first failure. Explain every hard stop and route absent targets to repair. Render countdown from a server deadline locally without extra attention events. Update via the existing revisioned stream. A dismissed same-cause failure remains visible in history. No new card per tick, retry, peer or window.
8. Update `docs/worktrees-and-checks.md`, `docs/attention-and-alerts.md`, `docs/archives.md` and `docs/feature-flags.md` for integrated behavior. Compare anonymous refusal, repeated-alert, repair, uncertainty and exhaustion counts before wider rollout. Keep preview default off. Roll back on unexpected targets, repeated force, false success or unchanged re-alert. Stop pending retries and invalidate tokens while preserving evidence and uncertainty guards.

## Verification

Start with a failing focused regression. Use disposable temp roots, fake agents and fake Q&A, never operator data. Run from the repository root on Node 24 or newer.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/task-worktree-retention-cleanup.test.ts test/task-worktree-retention-observer.test.ts test/worktree-inbox-cleanup.test.ts test/worktree-automatic-cleanup.test.ts test/worktree-cleanup-inbox-card.test.ts test/shared-inbox.test.ts test/inbox-figures.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- e2e/specs/inbox-worktree-cleanup.spec.ts
node scripts/check-doc-links.mjs
```

Read `e2e/README.md` before extending that spec. Use role and label selectors, test desktop and narrow layouts and call `expectContentClearsBorder` on new modals. Capture gitignored proof for review. Keep whole-suite runs in CI. Follow the repository’s preview and release-card rules.

Use a fake clock to verify deadlines, overdue wakes, partial batches, ordinary proof failures, cancel versus confirm, restart, crashes, two clients, dismissal during execution, Settings contention, feature changes and stale generations. Verify one initial attempt plus at most two retries and zero automatic force attempts. Exercise the integrated Playwright case from the index with a first-failure prompt during backoff, cancellation, force confirmation, one changed lease and durable results. Assert browser and desktop counts agree throughout.

## Exit and handoff

Merge only when every retry can be explained by a single recorded sequence, unresolved archive recovery remains intact and the two-case incident no longer oscillates. All outcomes must survive reload.

**Handoff** · Final preview behavior is complete. Wider rollout and retirement of the legacy path require the normal separate flag lifecycle. No additional phase is required for these guarantees.

## Cross-phase audit

Phase 1 owns notification identity, Phase 2 admission and receipts, Phase 3 force consent and Phase 4 recovery holds. Only this phase schedules ordinary retries. No timer grants destructive authority, clears dismissal, fabricates archive success or widens the reviewed set. Each phase lands after the direct prerequisite named above.
