# Phase 3: Guarded checkout return and reuse

## Outcome and entry

Requires merged Phase 2, and the planning PR directly. In mission-control recycle managed checkouts with demonstrably safe provider operations, report precise holds and preserve all durable obligations across restart. No historical cleanup campaign.

## Implementation

1. Generalize TaskManager.enqueueRetentionCleanup and its repository-serialized queue to admit a typed session obligation or task key with persisted repo keys. Replay from the obligation, preserve owner/generation per attachment, and recheck report-only and exclusive ownership at claim and final provider mutation. Preserve legacy behavior for unenrolled work. Extend the cleanup state shown on the task/history entry to identify returned, pending and held repositories.

2. Trace WorktreeManager.releaseLocked, beforeReset, markReturning and WorktreeGit.reset through the shared hard reset, clean, verification and publication. Demonstrate provider-backed external write exclusion acquired before the final fingerprint and held through handoff; account for pre-opened handles and mappings and the next tenant. If unavailable, keep the exact native lease held and explain why. The slot lock alone does not fence external writers. Never infer safety from a clean delta or an empty process scan.

3. In dispatcher.ts factor guarded disposable generation removal. Record removal intent before mutation, verify registered marker, owner, recovery pin, unexpired proof, Git state and occupancy under protection. Allow force only with proven write exclusion; preserve the branch. If the provider cannot prove coverage, retain the checkout, including dirty or uncertain trees. On restart reconcile absence versus replacement by generation; never remove a replacement. Persist partial returns and surface a safe retry. Restore protections on interruption before continuing any native reset or disposable removal.

4. Tie successful provider results to durable episode settlement exactly once. Respect concurrent resume, merge, report-only, expiry and changed fingerprints. Update worktree, session and operator docs with actual supported provider capabilities, retry controls, and expected holds.

## Verification and exit

Run node --test --import ./test/setup-state.mjs --import tsx test/task-worktree-return.test.ts test/task-worktree-retention-cleanup.test.ts test/worktree-return-safety.test.ts plus new provider fixtures. For native slots and dirty disposable trees, inject external writes after fingerprint via fresh paths and pre-opened handles. Verify exact bytes survive on unsupported providers and no stale writer affects the next tenant on supported providers. Inject crash after removal before accounting, with absent and reused paths. Cover partial multi-repo return, duplicated requests, blocked or expired evidence, and no return in report-only mode.

Run npm run build and npm run test:e2e covering task-worktree-return and retention plus new lifecycle scenarios. Return a safety-proven fixture slot to B, resolve A’s historical and secondary PRs after restart through its persisted URL bindings, assert quorum and isolation, and restore A’s files through its link. Verify safe holds through the UI on ordinary file systems. Run typecheck, lint, konsistent and smoke; meet the repository’s full landing gates. A simulated exclusion callback alone is insufficient evidence of a provider capability.

## Handoff and audit

Final phase owns the integrated capacity and recovery proof. No downstream phase is assumed. Where native or disposable backing storage cannot enforce write exclusion, the delivered contract is a visible retryable hold. Do not claim capacity was reclaimed on those providers. Phase 1 provenance and Phase 2 artifact lifetimes remain authoritative.
