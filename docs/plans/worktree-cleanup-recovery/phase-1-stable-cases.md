# Phase 1 · Stable cleanup cases and dismissal

**Entry** · Mission Control only. Planning pull request merged. No implementation prerequisite. Read [the source](plan.md) and [index](phased-plan.md).

**Owns** · Stop a missing scout from repeatedly invalidating a dismissed pool alert. Make dismissal reversible per case while retaining one Inbox card. This phase introduces no new removal or retry mechanism.

## Implementation order

1. Reproduce the source timeline in `test/worktree-automatic-cleanup.test.ts`. Full sweep drafts from an archive error, cheap revalidation drops absent task checkouts, and slot revalidation relies on quarantine. The existing `attentionMoved` ignores time but cannot compensate for a changing set. The aggregate occurrence includes every issue and the Q&A revision.
2. Register a default-off `worktree-cleanup-recovery` preview in `src/shared/feature-flag-registry.ts` under the automatic cleanup gate. Add optional capability and revision fields to `src/shared/worktree-automatic-cleanup.ts`, `types.ts` and the existing SSE snapshot/event. Make the daemon the capability source. Preview off retains existing behavior. With this phase alone enabled, offer inspection, Q&A and dismissal with links to Settings for actions. Reject legacy ID-only Inbox cleanup with refresh-required while enabled. Hide unavailable controls until their owning phase. This prevents a new case from invoking the old broader remover.
3. In `src/server/worktrees/cleanup-attention.ts`, derive opaque case ID, resource generation, presence, actionability, normalized blocker and material occurrence. Join aliases by proved physical identity across task position, pool lease, holding and leftover records. Match task resource generation, repository identity and lease or entry ownership. Keep a distinct archive obligation keyed to its original job across path loss. Reuse observations while unresolved. Never use time, display details, peer count or raw PID as identity.
4. In `automatic-cleanup.ts` and `automatic-cleanup-daemon.ts`, feed sweep, startup, post-action, Settings and event-driven refresh through one classifier. Distinguish registered, unregistered, missing with or without registration and uncertain. Verify roots, absence and complete Git inventory before saying missing. Retain unknown observations with inspection status and bounded refresh. A remaining obligation survives absence. Close only after both owner and resource agree. Preserve detection time and selections by generation. Prevent stale async previews from replacing newer results. Keep the 128-item projection bound, provide deterministic continuation before capping and page over the same authoritative observations. A temporary off-page case is not resolved.
5. Use `src/server/attention-dismissals.ts` and `src/shared/protocol.ts` for revision-based durable writes. Key by case with occurrence covering generation, material blocker, safety and available remedy. Check the rendered basis and current occurrence atomically. Support explicit reopen by a revisioned cleared marker that cannot match a valid occurrence, preventing stale writers from undoing it. Respect key and batch limits. Never trim dismissals with operation history. Capture the old projection before migration, transfer a matching aggregate dismissal once to proved members, and surface ambiguity once if membership is unknown. Preserve legacy read reports, Q&A, restored paths and sweep history. No speculative retries or deletes on upgrade. Persist new auxiliary state separately if needed in `src/server/db.ts` with idempotent migration. Do not break strict legacy sweep parsing.
6. Filter individual cases in `src/shared/inbox/fold.ts` before folding and counting. Keep the browser, `src/server/inbox-figures.ts`, registry and `src/web/useEventStream.ts` aligned. Make semantic updates revisioned and single-source. Suppress redundant `inbox-cleanup.ts` emission while keeping the legacy path compatible. Ignore out-of-order events and resynchronize on reconnect. A requested answer may reappear once without changing dismissals. Do not introduce new report or desktop alerts. Deduplicate any existing delivery by material transition across daemon restarts.
7. Update `AttentionInbox.tsx`, `WorktreeCleanupInboxCard.tsx`, `WorktreeSettingsPanel.tsx`, web API and styles. Add **Dismiss**, **Dismiss selected**, row dismissal and **Show in Inbox**. Include the exact path, repository, owner, presence, reason, unknown previews, copy and session or Worktrees links. Keep dismissed cases accessible from Worktrees. Retain selection through Q&A without reviving changed targets. Document in `docs/attention-and-alerts.md`, `docs/worktrees-and-checks.md` and `docs/feature-flags.md`.

## Verification

Start with a failing focused regression. Use disposable temp roots, fake agents and fake Q&A, never operator data. Run from the repository root on Node 24 or newer.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/worktree-automatic-cleanup.test.ts test/shared-inbox.test.ts test/inbox-figures.test.ts test/attention-dismissals-http.test.ts test/worktree-cleanup-inbox-card.test.ts test/worktree-inbox-cleanup-qa.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- e2e/specs/inbox-worktree-cleanup.spec.ts
node scripts/check-doc-links.mjs
```

Read `e2e/README.md` before extending that spec. Use role and label selectors, test desktop and narrow layouts and call `expectContentClearsBorder` on new modals. Capture gitignored proof for review. Keep whole-suite runs in CI. Follow the repository’s preview and release-card rules.

Replay 64 sweeps interleaved with rechecks, restarts, incomplete reads, peer changes, two-window dismissal races, legacy matching and unmatched keys, flag flips, Q&A and a replacement generation. Verify two unchanged cases stay dismissed, one changed case appears alone, category off suppresses counts, and an answer or detail refresh causes no repeated ask.

## Exit and handoff

Merge only with the failing sequence fixed, old state preserved and browser proof of dismissal, restore and zero-or-one count. No force or repair controls yet.

**Handoff** · Phase 2 consumes the case generation, semantic projection, authority gates, bounded pages and Worktrees surface. It must not derive another dismissal key or interpret a missing path as a deletion.

## Cross-phase audit

The case key and material occurrence serve different purposes from an execution token. A stable case cannot authorize changes. Later results, review pauses and timer ticks attach to this identity without rearming a dismissal. Phase 4 owns resolving the two missing-resource classes, while this phase only classifies and displays them.
