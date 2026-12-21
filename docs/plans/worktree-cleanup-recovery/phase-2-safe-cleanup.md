# Phase 2 · Safe cleanup and durable results

**Entry** · Mission Control only. Planning pull request and Phase 1 merged. Read [the source](plan.md) and [index](phased-plan.md).

**Owns** · Give each ordinary attempt a durable result that survives the last row disappearing. Only proved-safe cleanup runs. Require stable cases, pages, revisions and the preview capability gate. Force, stale record changes, recovered archive publication and scheduled retries stay out of scope.

## First step · Protect ordinary deletion and reset

**Enable each operation only after proof.** Start with ordinary deletion and pool reset disabled. Prototype each in disposable repositories on macOS and Linux with the shipped runtime. Record passing commands and results by operation, owner, OS, filesystem and Git layout. Without that proof, disable the action with a reason in the card, refuse it at preview and execution and block retries, including after restart. A feature flag cannot bypass this check. Inspection and independently proven actions remain available. Recheck capability after every wait.

**Bind the review to objects.** A clean status can go stale. In `manager.ts` slot validation precedes `git.reset(slot.path, …)`. In `git.ts` detach and clean resolve a name separately. Git removal and `remove-tree.ts` also use names. Under existing owner reservations, pin the trusted parent chain, directory and any private Git registration and common directory with no-follow handles at preparation. Bind the token to these handles, the lease version, generation, linkage, HEAD, index and preservation inventory. Bound handle use and release on cancellation, expiry or completion. A retry must reacquire and prove the original identity or stop. Never infer continuity from a reused path or inode after restart.

**Ordinary deletion.** Establish the shared mechanism here before Phase 3. Journal intent and use exclusive, same-filesystem moves relative to held parents into private staging. Compare each captured object against its still-open handle after the move, including the exact linked administration entry. Prove both directions of Git linkage, or protected absence of any registration for an unregistered child. Recheck cleanliness and publication under exclusive control. Remove only verified entries through held descriptors without following links. Require protection against child swaps, relinking and new writes through final unlink. Never rerun a pathname remover, prune or authorize loss to make this succeed.

**Pool reset.** Keep the lease fenced throughout detach, reset, clean, verification and return. Prototype running Git from a child rooted via `fchdir` on the held checkout with explicitly pinned worktree, index and private Git directory under exclusive control. Prove Git cannot reopen a substituted path through absolute names, config or backlinks. A pinned working directory alone is insufficient. Protect descendants and preserved content against concurrent writers across both commands. If isolation cannot be established, refuse before the first write. Verify expected detached HEAD, preservation, registration and original slot mapping before conditionally publishing the same lease version as reusable. Never substitute deletion for a refused reset.

**Stop on change.** Skip before mutation on changed evidence. If a move captured a substitute, never traverse or delete it. Restore only into a verified vacant name without overwrite. If a command may have run or restoration is unsafe, retain all objects and recovery locations, fence the slot, preserve accounting and record an uncertain result for reconciliation. Never resume clean by the old path, re-lease or automatically replay a partial operation.

## Implementation order

1. In `src/server/db.ts` migrate daemon-owned operation and target receipts with request uniqueness, operator scope, payload digest, case generation, action, outcome, reason, timestamps and verified effects. Persist pre-mutation intent and per-position progress independently of the sweep blob. Cap completed history at 100 batches and 30 days. Keep pending and uncertain obligations until resolved. Keep a replay tombstone through the request window, reject expired requests without fresh preparation and never expire Phase 1 dismissals. Omit secrets, commands, file contents and machine paths from telemetry. Foreman never accesses SQLite.
2. Extend `src/shared/worktree-automatic-cleanup.ts`, `src/server/routes.ts` and `src/web/lib/api.ts`. Under `/api/worktrees/inbox-cleanup`, add POST preview and execute and bounded operation/history reads. Require trusted loopback JSON, strict schemas via `parseBody`, both live gates and current capability. Prepare ordinary cleanup with a request ID and explicit ID-generation pairs. Resolve membership and repository positions server-side. Reject wildcard, raw paths, unknown modes, duplicate or oversized input. At most 128 physical targets after expansion. Display separate pages before selection. Execute with request ID and an opaque short-lived token bound to operator context, action, membership, safety revisions and expiry. No token in logs. An older client under preview gets a refresh instruction.
3. Extend `src/server/worktrees/operations.ts` and `inbox-cleanup.ts`. Reuse Settings preview fingerprint inputs. Add ownership, path identity, lease version and content-loss evidence beyond an item ID. Freeze the exact expanded targets. Persist acceptance and consume the two-minute token atomically. Same request and payload returns the original receipt even after a lost reply, different payload conflicts. Competing requests cannot reuse consent. After restart invalidate unused tokens. Return an operation ID and stream progress using the existing semantic producer. An unavailable read shows unknown until reconciled.
4. Implement a single target admission path under `WorktreeOperationsService.exclusive`. Acquire task and overlapping path reservations once with `use-reservation.ts` and existing owner locks. Fail closed on changed owner, non-terminal status, use or grant, home uncertainty, process occupancy or failed observation, transfer, check, maintenance, archive hold, unsafe directory, mount, symlink, nested repository or mismatched registration. Repeat proofs after waits and immediately before mutation. Coordinate with Settings and retention through the same reservations. Rollback prevents new mutations and defers conflicting old actions while outcomes are uncertain.
5. In `src/server/tasks.ts` and `dispatcher.ts`, separate target-specific accounting from task-wide reclaim. Never kill an agent, clear an unselected sibling, or release a terminal as a side effect. Use ordinary preservation and publication checks including ignored work and detached commits. Use only the proven operation for this owner. Return only a proved-safe native lease via `manager.ts`, remove only a proved-safe disposable checkout or ownerless inventory child through its existing owner. Keep unsupported, unverified, dirty, locked, holding and loss-bearing targets blocked with a typed remedy. Do not call direct destructive fallbacks. Use the domain owner to verify each effect, then conditionally clear the released position and rebase surviving retention on its remaining generation. Preserve retention until every covered obligation settles.
6. Place last attempt, progress, per-target explanation and batch summary above the table in `WorktreeCleanupInboxCard.tsx`. Expand individual paths, retain ordinary defaults only for eligible completed tasks and offer selected or all displayed eligible targets. Keep active cases locked. Read the receipt on reconnect or timeout. Show verified removal, pool return, already absent, skipped change, blocked, failed or uncertain with reason and remaining registration. Report only measured bytes as freed. Keep the outcome reachable after auto-advance through **Settings → Worktrees → Cleanup history** in `WorktreeSettingsPanel.tsx`. Allow keyboard and click dismissal of settled notices and preserve selectable text. Document ordinary authority, history and recovery in `docs/worktrees-and-checks.md`.
7. Reconcile interrupted operations on boot under the original generation. Never replay an ambiguous mutation. Classify missing files with failed accounting as repair-needed and preserve the older obligations. Gate mutation capabilities independently of the category visibility toggle.

## Verification

Start with a failing focused regression. Use disposable temp roots, fake agents and fake Q&A, never operator data. Run from the repository root on Node 24 or newer.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/worktree-inbox-cleanup.test.ts test/worktree-manager.test.ts test/task-worktree-retention-db.test.ts test/worktree-cleanup-inbox-card.test.ts test/worktree-settings-panel.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- e2e/specs/inbox-worktree-cleanup.spec.ts
node scripts/check-doc-links.mjs
```

Read `e2e/README.md` before extending that spec. Use role and label selectors, test desktop and narrow layouts and call `expectContentClearsBorder` on new modals. Capture gitignored proof for review. Keep whole-suite runs in CI. Follow the repository’s preview and release-card rules.

**Deterministic replacement tests.** In `test/worktree-inbox-cleanup.test.ts` and `test/worktree-manager.test.ts`, use real Git and the native boundary with test barriers, never sleeps. For each deletion owner and pool return, pause after the final clean check before mutation. Rename reviewed A aside and substitute a real directory B with modified tracked, untracked and ignored sentinel files. Repeat with a parent, nested child and private Git registration swapped. For deletion also replace the public name after capture and compete for a staging name. For reset pause before detach, between detach and clean and before return. Inject a new local edit in A and test that exclusion prevents the write or the operation stops without losing it.

Compare identities, sentinel bytes, index, HEAD, refs, links, preservation files, unrelated peer status and lease version. Require B and the peer to survive unchanged, no mutation of A on preflight mismatch, no redirected deletion or clean and no unsafe slot reuse. Assert skipped or uncertain receipts, restart without replay and refusal in the UI, both routes and later retries when unsupported. Positive controls must delete only the clean selected pair or return only the expected clean slot with preserved files intact. Record the matrix before enabling either operation.

Use real temporary Git checkouts. Verify migration twice, replay conflicts, 129 targets, expired tokens, malicious input, partial task release, unaffected siblings, owner changes during waits, crash before and after effects, bounded history and preserved unresolved records. Exercise two clients, stream-before-response and recovery of the final receipt after reload. Assert ordinary cleanup refuses every local loss fixture and old requests cannot bypass the preview.

## Exit and handoff

Require passing replacement tests and positive controls for every enabled deletion and reset combination. Merge when confirmed safe actions work end to end, no destructive fallback runs and receipts remain accurate even when delivery fails.

**Handoff** · Phase 3 adds one destructive mode to this protocol. Phases 4 and 5 extend reasons, effects and admission without relaxing the selection or idempotency contract.

## Cross-phase audit

Rechecked Phase 1 projection and selection. Case IDs belong to the projection, request IDs to acceptance and generations to the owner. A selected case spanning multiple repositories must expand before review. Status updates do not change occurrence merely because another attempt ran. A blocked manual attempt never starts a timer in this phase.
