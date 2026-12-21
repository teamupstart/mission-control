# Phase 2 · Safe cleanup and durable results

**Entry** · Mission Control only. Planning pull request and Phase 1 merged. Read [the source](plan.md) and [index](phased-plan.md).

**Owns** · Give each ordinary attempt a durable result that survives the last row disappearing. Only proved-safe cleanup runs. Require stable cases, pages, revisions and the preview capability gate. Force, stale record changes, recovered archive publication and scheduled retries stay out of scope.

## Implementation order

1. In `src/server/db.ts` migrate daemon-owned operation and target receipts with request uniqueness, operator scope, payload digest, case generation, action, outcome, reason, timestamps and verified effects. Persist pre-mutation intent and per-position progress independently of the sweep blob. Cap completed history at 100 batches and 30 days. Keep pending and uncertain obligations until resolved. Keep a replay tombstone through the request window, reject expired requests without fresh preparation and never expire Phase 1 dismissals. Omit secrets, commands, file contents and machine paths from telemetry. Foreman never accesses SQLite.
2. Extend `src/shared/worktree-automatic-cleanup.ts`, `src/server/routes.ts` and `src/web/lib/api.ts`. Under `/api/worktrees/inbox-cleanup`, add POST preview and execute and bounded operation/history reads. Require trusted loopback JSON, strict schemas via `parseBody`, both live gates and current capability. Prepare ordinary cleanup with a request ID and explicit ID-generation pairs. Resolve membership and repository positions server-side. Reject wildcard, raw paths, unknown modes, duplicate or oversized input. At most 128 physical targets after expansion. Display separate pages before selection. Execute with request ID and an opaque short-lived token bound to operator context, action, membership, safety revisions and expiry. No token in logs. An older client under preview gets a refresh instruction.
3. Extend `src/server/worktrees/operations.ts` and `inbox-cleanup.ts`. Reuse Settings preview fingerprint inputs. Add ownership, path identity, lease version and content-loss evidence beyond an item ID. Freeze the exact expanded targets. Persist acceptance and consume the two-minute token atomically. Same request and payload returns the original receipt even after a lost reply, different payload conflicts. Competing requests cannot reuse consent. After restart invalidate unused tokens. Return an operation ID and stream progress using the existing semantic producer. An unavailable read shows unknown until reconciled.
4. Implement a single target admission path under `WorktreeOperationsService.exclusive`. Acquire task and overlapping path reservations once with `use-reservation.ts` and existing owner locks. Fail closed on changed owner, non-terminal status, use or grant, home uncertainty, process occupancy or failed observation, transfer, check, maintenance, archive hold, unsafe directory, mount, symlink, nested repository or mismatched registration. Repeat proofs after waits and immediately before mutation. Coordinate with Settings and retention through the same reservations. Rollback prevents new mutations and defers conflicting old actions while outcomes are uncertain.
5. In `src/server/tasks.ts` and `dispatcher.ts`, separate target-specific accounting from task-wide reclaim. Never kill an agent, clear an unselected sibling, or release a terminal as a side effect. Use ordinary preservation and publication checks including ignored work and detached commits. Return only a proved-safe native lease via `manager.ts`, remove only a proved-safe disposable checkout or ownerless inventory child through its existing owner. Keep unsupported, unverified, dirty, locked, holding and loss-bearing targets blocked with a typed remedy. Do not call direct destructive fallbacks. Use the domain owner to verify each effect, then conditionally clear the released position and rebase surviving retention on its remaining generation. Preserve retention until every covered obligation settles.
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

Use real temporary Git checkouts. Verify migration twice, replay conflicts, 129 targets, expired tokens, malicious input, partial task release, unaffected siblings, owner changes during waits, crash before and after effects, bounded history and preserved unresolved records. Exercise two clients, stream-before-response and recovery of the final receipt after reload. Assert ordinary cleanup refuses every local loss fixture and old requests cannot bypass the preview.

## Exit and handoff

Merge when confirmed safe actions work end to end, no destructive fallback runs and receipts remain accurate even when delivery fails.

**Handoff** · Phase 3 adds one destructive mode to this protocol. Phases 4 and 5 extend reasons, effects and admission without relaxing the selection or idempotency contract.

## Cross-phase audit

Rechecked Phase 1 projection and selection. Case IDs belong to the projection, request IDs to acceptance and generations to the owner. A selected case spanning multiple repositories must expand before review. Status updates do not change occurrence merely because another attempt ran. A blocked manual attempt never starts a timer in this phase.
