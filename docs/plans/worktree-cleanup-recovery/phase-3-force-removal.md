# Phase 3 · Confirmed bulk force removal

**Entry** · Mission Control only. Planning pull request and Phase 2 merged. Read [the source](plan.md) and [index](phased-plan.md).

**Owns** · Permanently remove entire selected eligible worktrees with one distinct confirmation. Show Force remove immediately on the first ordinary failure. Require the verified ordinary path, per-position selectors, token consumption, target reservations and durable outcomes. No automatic force, removal of unselected siblings, data repair, archive waiver or retry scheduler.

## First step · Prove identity through removal

**Release gate.** Before wiring force into any owner, prototype and test the boundary in disposable repositories on macOS and Linux, including the native addon as loaded by the shipped runtime. Record the supported combinations of OS, filesystem, Git layout and owner with the commands and results in the implementation review. Start unsupported. An unavailable primitive, incomplete proof or untested combination keeps that target disabled in the card and refused at both preview and execute, even under a live flag. Explain the limitation. Other proven targets may proceed.

**Why this is necessary.** `src/server/util/remove-tree.ts` spawns a recursive remover by name and can retry that name. `src/server/worktrees/git.ts`, `leftovers.ts` and `holding.ts` can pass paths to Git for unlock or removal. A directory can replace the reviewed object between validation and use. A process reservation, no-follow lookup or a final stat alone cannot close that gap. Inspect the held-directory and exclusive rename patterns in `native/state-lock/state_lock.cc`, the post-move identity check in `cleanup_receipt.h` and the withdrawal checks in `cleanup_payload.h`. These are precedents. Their suitability for worktrees still needs proof.

### Mechanism to prototype

1. **Pin what the person reviewed.** During preparation open the trusted root, parent chain and checkout with no-follow directory descriptors, verify mount and repository boundaries, and bind the token to held handles and their device, inode, type and generation. For linked trees pin the common Git directory and the exact private worktree administration entry as well. Check both directions of the checkout’s `.git` link and the entry’s `gitdir`, common directory, HEAD and lock state. Keep handles, without filesystem locks, until cancellation, expiry or completion. Bound handle use, refuse on exhaustion and invalidate tokens on restart.
2. **Take custody before deleting.** Under the owner reservations journal intent and move the named child relative to held parents into a fresh, exclusive, same-filesystem operation directory. Evaluate `renameatx_np` with `RENAME_EXCL` on macOS and `renameat2` with `RENAME_NOREPLACE` on Linux. These prevent destination overwrite but can still capture a replacement at the source. Compare the captured object to the still-open reviewed handle after the move. On mismatch never traverse or delete it. Restore only to a verified vacant original name without overwrite. If restoration is unsafe, preserve both objects, record their locations for recovery and mark the outcome uncertain. This temporary isolation is part of execution, never a user backup or automatic purge queue.
3. **Bind registration separately.** Serialize registration changes for the repository. Capture only the pinned private registration using the same exclusive move and post-move comparison in its own filesystem. Verify the recorded linkage and approved lock again on the captured pair before any destructive step. Prove that concurrent Git changes, registration reuse or relinking cannot cause an unrelated entry to be retired. If this cannot be enforced for a layout, refuse before moving anything. Never point a destructive Git command back at a reusable public name. Do not edit shared refs, unlock by the old path or prune other registrations. Unregistered targets require a complete absence proof and protection against a new conflicting registration.
4. **Delete only under verified custody.** Recheck both captures, the reviewed loss inventory and owner before committing. Traverse only through held descriptors with no-follow child operations, reject mount crossings and verify child identities before consuming them. Prove exclusive control of names used for final unlink, including in staging. A descriptor to a parent alone cannot prevent a child swap. If another writer can substitute an entry there, the prototype fails for that environment. Disable the existing pathname-based removal, reset and retry fallbacks for force. Verify the reviewed checkout and private registration outcomes independently and check the Git worktree list and refs afterward. Keep any partial result fenced for reconciliation. A crash, conflicting name or uncertain result never licenses deletion on restart.

## Implementation order

1. Extend the strict Phase 2 contracts in `src/shared/worktree-automatic-cleanup.ts`, `src/server/routes.ts` and web API. Expose force capability only after the feasibility gate passes for the target and both feature gates and the handler are active. Require a separate force preparation with explicitly selected IDs and generations. Recompute the loss inventory under the owning repository. Include hidden and ignored content risks, unpublished work, locks, holding copies and any unknown counts. No secret contents. Freeze reviewed eligible and ineligible sets. A newly eligible target requires fresh review. A missing target is a separate repair case.
2. In `operations.ts` and `inbox-cleanup.ts` bind each token to the exact review including observed identity, safety and loss fingerprint per target. Keep a two-minute review pause through the shared admission mechanism, with cancellation, expiry and flag invalidation. Never hold filesystem locks across the dialog. Wait for already running actions to settle before preparing. Reacquire owner reservations and recheck each target just before mutation. Fail a forged or invalid request as a whole. Skip a changed or unsafe individual without disturbing still-authorized peers. Repeated confirmation returns the original receipt. Refuse new starts after expiry or restart. Never replay force after loss of response.
3. Enforce the Phase 2 hard stops in the server. Permit only explicit content-loss exceptions for dirty, unmerged, unpublished, ignored files and reviewed managed locks. Verify canonical containment, directory identity, parent chain, device boundaries, no mount or independent nested repository, correct main repository and Git metadata. Use descriptor-relative no-follow removal and stop on a changed observation. Unknown content amounts can be warned about only if the exact managed target and safety are proven. A directory disappearing cannot justify deleting its replacement.
4. Implement the six policies below through the existing owners. Inspect their current fallbacks. Some direct paths already force, unlock or prune. The new path must not run a repository-wide prune, follow links, weaken permissions, delete shared Git data or fall back to arbitrary recursive deletion after a failed Git command.

| Target | Execution and proof |
| --- | --- |
| Task checkout | Use the Phase 2 per-position task adapter and `dispatcher.ts`. Force the exact linked checkout only after the required archive gate. Preserve branches, terminals and sibling task positions. Skip providers that cannot isolate it. |
| Pool slot | In `manager.ts` and `operations.ts` keep the slot fenced from reacquisition through owner release and destruction, with version and lease checks. Remove even if normal return would make it available. A replacement slot is a new resource. |
| Direct leftover | In `leftovers.ts` prove root, exact child and ownerlessness again and safely remove only that tree. |
| Registered leftover | Verify registration, reviewed lock ownership and linked path. Refuse foreign locks. If removal fails after an approved unlock, restore the lock only if identity remains stable and record both effects. |
| Unknown repository | Require a managed disposable child, independent proof of ownership boundaries and main-checkout exclusion. Otherwise explain the hard refusal. Never treat an unfamiliar path as disposable by default. |
| Holding entry | In `holding.ts` serialize against restore and purge. Restrict to stuck states. Verify manifest, original and held content identities. Preserve normal held entries and any uncertain manifest until removal and registration outcomes are verified. |

5. In `WorktreeCleanupInboxCard.tsx` and web styles add explicit selection and **Force remove selected…** before ordinary cleanup or immediately after the first failure. Show a disabled reason and safer remedy on hard stops. Keep ordinary defaults distinct from destructive selection. Allow all displayed eligible worktrees on the current page and individual checkouts. Open one inset modal with the exact warning in the source, named paths, consequences per row and totals for selected, eligible and skipped. Focus Cancel, support Escape and focus return. No typed name or required backup. Only the distinct **Permanently remove N worktrees** button executes and it is unavailable for zero. No default Enter submit.
6. Keep progress and mixed results available through history after the final row vanishes. Distinguish a deleted directory with a stale registration from complete removal. Do not count a reset as force success. Show failed force as a new receipt with a fresh review action, never a reusable approval. Update `docs/worktrees-and-checks.md` and `docs/attention-and-alerts.md`.

## Verification

Start with a failing focused regression. Use disposable temp roots, fake agents and fake Q&A, never operator data. Run from the repository root on Node 24 or newer.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/worktree-inbox-cleanup.test.ts test/worktree-manager.test.ts test/worktree-leftovers.test.ts test/worktree-holding.test.ts test/worktree-cleanup-inbox-card.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- e2e/specs/inbox-worktree-cleanup.spec.ts
node scripts/check-doc-links.mjs
```

Read `e2e/README.md` before extending that spec. Use role and label selectors, test desktop and narrow layouts and call `expectContentClearsBorder` on new modals. Capture gitignored proof for review. Keep whole-suite runs in CI. Follow the repository’s preview and release-card rules.

**Deterministic replacement test.** In `test/worktree-inbox-cleanup.test.ts`, exercise the real native boundary with test barriers inside the owner, without timing sleeps. Create a linked checkout A, a separate directory B containing a unique sentinel and an unrelated registered peer. Pause after final validation but before the exclusive move, rename A aside and put B at A’s old name. Resume. Repeat independently for the private Git administration directory, link or lock changes, a parent swap, and a new occupant at the old path after capture. Inject a competing staging entry and a crash between the two captures. Compare directory identities, sentinel bytes, registration links, locks, refs and the peer’s Git status before and after. Require that no replacement or unrelated tree is deleted or overwritten, the pre-capture mismatch leaves A intact, no wrong registration is removed, and the receipt reports the skip or unresolved recovery. Test restart without replay. A no-race control must remove exactly the approved pair. Exercise unsupported capability through both HTTP routes and the disabled UI. Record results per platform before enabling it.

Run temporary repository cases for all six policies. Verify dirty and ignored fixtures disappear only after confirmation. Check main trees, refs, remote configuration and unselected paths before and after. Cover occupied and unknown states, active or warming leases, archive refusal, foreign locks, interrupted unlock, nested repositories, mocked mount boundaries, symlink swaps, two clients, changed selection, expiry and crash. In Playwright select all, cancel, retry review, change one lease, confirm once, verify each result and reload. Prove a refused item does not prevent a safe peer.

## Exit and handoff

Merge only with the capability matrix, passing replacement and positive-control tests for every enabled combination, a real filesystem assertion per supported class and zero destructive effects for every hard stop. The operator can see what was skipped and why.

**Handoff** · Phase 4 reuses confirmation and per-owner handling for repair without inheriting force authority. Phase 5 consumes pending review, cancellation and execution signals for scheduling.

## Cross-phase audit

Checked phases 1 and 2. Phase 1 prevents redisplay of unchanged dismissed cases. A first failure remains accessible through the receipt even if already dismissed. Phase 2 tokens cannot execute force. Phase 3 owns the proof for all six force policies. Any later exact registration retirement must meet the same identity guarantee or refuse. No new generation, grant, recovery scope or retry authority is implied by a prior review.
