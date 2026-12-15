# Phase 1: Shared Refcounted Materialized View

Source plan: [plan.md](plan.md)
Phased index: [phased-plan.md](phased-plan.md)
Repository: `mission-control` (single-repository phase)

## 1. Outcome and Engineering Value

Replace per-judge duplicate loose-object lease directories (`workflow-repositories/leases/<leaseId>`) with **one shared, refcounted read-only materialized object directory per sealed digest**.

- **Lazy on first reader:** No loose-object materialization occurs until the first repository reader (Stage 2 Persona or Local Inspector) actually runs, so submissions that fail Stage 1 deterministic checks (`typecheck`/`test`/`lint`) pay zero materialization cost.
- **1x per round across parallel and sequential stages:** Concurrent judges in Stage 2, Stage 3, Stage 4, and Local Inspector share a single single-flight verified loose-object store (`mode 0o400`) and a single `RepositoryArtifactStorage` byte charge, cutting peak temporary storage pressure by 3x per run and eliminating 7-8 redundant verify/zlib-compress/write passes per No-Mistakes round.
- **Guaranteed cleanup between review rounds:** As soon as a round returns changes to the author, completes, or terminates (releasing its submission claim) and all active readers settle, the shared materialized view is torn down through the verified native removal worker and its temporary storage charge is released before or alongside digest deletion.
- **Full per-judge isolation preserved:** Each workload retains its own `mission-repository-workload-*` temp root, private credentials directory, stdio MCP child process, descriptor JSON, attempt budgets, cursor HMAC secret, and audit journal + seal.

## 2. Entry Criteria and Direct Phase Dependencies

- **Direct prerequisites:** Planning PR merged (`docs/plans/builtin-persona-repository-access/*` present on default branch).
- **Code prerequisites:** None. Runs concurrently with [Phase 2](phase-2-persona-workload-parity-and-guidance.md).

## 3. Scope and Explicit Non-Goals

### In scope
- Additive SQLite schema (`workflow_repository_shared_views` + nullable non-unique `shared_view_id` and `shared_view_released` columns on `workflow_repository_local_owners`).
- Single-flight lazy shared materialization, directory identity verification, per-caller workload attachment, reader refcounting, and verified between-round teardown in `WorkflowRepositoryArtifactService` and `RepositoryOwnership`.
- `LocalRepositoryWorkloadOwnership` launch gate and `confirmClosed` updates supporting both `shared_view_id` and legacy `lease_id` rows.
- Hooking `WorkflowStore.releaseUnusedRepositoryClaims` / `service.release()` so releasing the last submission claim for a digest triggers shared-view cleanup once active readers settle.
- Startup and maintenance reconciliation for shared views while preserving legacy per-workload `lease_id` recovery.
- Focused unit, concurrency, storage-limit, and crash-recovery tests.

### Explicit non-goals
- Changing `src/repository-mcp/server.ts`, `src/server/workflows/persona-workload/reader.ts`, or `git.ts` (already verified strictly read-only against `objectDirectory`).
- Changing built-in Personas, built-in workflow versions, feature-flag degradation, spend telemetry, OAuth retry, prompt guidance, or dashboard UI (owned by Phases 2 and 3).
- Removing legacy `lease_id` / `lease_nonce` / `lease_cleanup_claimed` / `lease_deleted` columns or breaking pre-upgrade recovery rows.

## 4. Repository Findings and Inherited Contracts

- `src/server/workflows/persona-workload/git.ts` creates a disposable bare wrapper in `tmpdir()` per Git command, passes `GIT_OBJECT_DIRECTORY: join(root, "objects")` with `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0`, and reads `join(root, "shallow")` read-only. It never writes to `objectDirectory`, and `verifyDirectoryAndMeasure` (`repository-artifact/format.ts:223`) writes every loose object with mode `0o400`.
- `src/server/db.ts:1925` defines `lease_id TEXT UNIQUE` on `workflow_repository_local_owners`, preventing multiple concurrent workloads from referencing one shared directory through `lease_id`.
- `src/server/workflows/repository-artifact/service.ts:1080-1115` allocates a brand-new `leases/<uuid>` on every `materialize()` call and runs `verifyPublished(identity.digest, signal, path)`.
- `src/server/workflows/repository-artifact/ownership.ts:235-243` checks `canRemove(digest)` against active claims and `workflow_repository_local_owners.lease_deleted = 0`.
- `src/server/workflows/store.ts:9940` (`releaseUnusedRepositoryClaims`) releases claims when rounds return for repair or terminate; `WorkflowRepositoryArtifactService.reconcile()` runs at startup and periodic maintenance.

## 5. Implementation Steps (Execution Order)

1. **Additive SQLite schema (`src/server/db.ts`):**
   - In table creation and migration (`migrate`), create `workflow_repository_shared_views`:
     - `id TEXT PRIMARY KEY`
     - `digest TEXT NOT NULL REFERENCES workflow_repository_artifacts(digest) ON DELETE CASCADE`
     - `nonce TEXT NOT NULL`
     - `state TEXT NOT NULL CHECK (state IN ('creating','ready','releasing','deleted'))`
     - `device TEXT`
     - `inode TEXT`
     - `byte_count INTEGER NOT NULL DEFAULT 0`
     - `cleanup_claimed INTEGER NOT NULL DEFAULT 0`
     - `created_at INTEGER NOT NULL`
     - `deleted_at INTEGER`
   - Add partial unique index `idx_repository_shared_views_active_digest` on `workflow_repository_shared_views(digest) WHERE state IN ('creating','ready')`.
   - Call `addColumn` on `workflow_repository_local_owners` for:
     - `shared_view_id TEXT` (indexed with `CREATE INDEX IF NOT EXISTS idx_repository_local_owners_shared_view ON workflow_repository_local_owners(shared_view_id)` right beside the `addColumn` call, following AGENTS.md migration rules)
     - `shared_view_released INTEGER NOT NULL DEFAULT 0`
   - Keep existing `lease_id`, `lease_nonce`, `lease_cleanup_claimed`, `lease_deleted` and all CHECK constraints intact.

2. **Ownership ledger (`src/server/workflows/repository-artifact/ownership.ts`):**
   - Add typed methods for shared views:
     - `activeSharedView(digest)` (returns `creating` or `ready` row).
     - `createSharedView(id, digest, nonce, now)` (inserts `state='creating'`).
     - `markSharedViewReady(id, nonce, identity: { device, inode, bytes })` (transitions `creating` -> `ready`).
     - `attachWorkloadSharedView(workloadId, viewId)` (sets `shared_view_id = viewId, shared_view_released = 0` where `shared_view_id IS NULL AND lease_id IS NULL`).
     - `releaseWorkloadSharedView(workloadId)` (sets `shared_view_released = 1` where `group_pid IS NULL`, returning `{ viewId, digest }`).
     - `canRemoveSharedView(viewId)`: true iff zero active submission claims exist for `digest` (`workflow_repository_snapshot_claims WHERE digest=? AND state!='released'`) AND zero live workload references exist (`workflow_repository_local_owners WHERE shared_view_id=? AND (group_pid IS NOT NULL OR shared_view_released=0)`).
     - `claimSharedViewCleanup(id, nonce)` and `confirmSharedViewDeleted(id, nonce, now)` (`state='releasing'` -> `'deleted'`).
     - `outstandingSharedViews()` (all views with `state != 'deleted'`).
   - Update `canRemove(digest)` to also require `NOT EXISTS (SELECT 1 FROM workflow_repository_shared_views WHERE digest=? AND state!='deleted')` so digest files stay intact until any shared view referencing that digest finishes releasing.

3. **Single-flight lazy materialization & verified teardown (`src/server/workflows/repository-artifact/service.ts`):**
   - Add an in-memory single-flight table `private readonly sharedMaterializing = new Map<string, { promise: Promise<ReadySharedView>; waiters: number; controller: AbortController }>()` keyed by `digest`.
   - Split `materialize(request, signal)` cleanly into two steps so **every** resolved caller (initiator, single-flight waiter, and reuse caller) attaches its own workload before receiving a lease:
     - **Step A - Ensure a ready shared view for `identity.digest`:**
       - Run `checkRequest(identity)` and `this.start()` as today.
       - Under `this.exclusive`, inspect for an existing `ready` shared view for `identity.digest` (verifying `lstat` `dev`/`ino` matches the recorded row and `owner.json` marker) or an existing in-flight `sharedMaterializing.get(identity.digest)` entry.
       - If an in-flight entry exists, increment `waiters` and await it outside `this.exclusive` using `untilAbort(entry.promise, signal)`; decrement `waiters` in `finally`, and abort `entry.controller` only if `waiters === 0` (so one caller aborting never cancels the shared build for other waiting judges).
       - Otherwise, create the single-flight entry (`waiters = 1`), allocate one `leases/<viewId>` directory, record `createSharedView`, run `verifyPublished(identity.digest, entry.controller.signal, path)` once, write `owner.json` with `reader: { digest, device, inode, bytes, shared: true }`, sync directory, and call `markSharedViewReady` (clearing the map entry in `finally`).
     - **Step B - Attach THIS caller's workload under `this.exclusive`:**
       - Every caller that obtains a ready shared view from Step A (including every successful single-flight waiter and reuse caller) MUST enter `this.exclusive`, re-run `checkRequest(identity)` and `signal.throwIfAborted()`, confirm the shared view row is still `ready` and matches its `lstat` (`dev`, `ino`), and call `ownership.attachWorkloadSharedView(identity.workloadId, view.id)` (recording `shared_view_id = view.id, shared_view_released = 0` for that caller's own `workloadId`, so its subsequent `LocalRepositoryWorkloadOwnership.runProvider` launch gate succeeds).
       - An aborted waiter exits Step A before Step B runs and never attaches a dangling row; if the initiator aborts while other waiters remain, the shared build completes for the remaining waiters and only non-aborted callers attach in Step B.
       - Ensure `this.readerDigests` / storage charge are tracked and return `{ identity, descriptor: descriptor(manifest, identity.digest, view.id), objectDirectory: join(this.root, "leases", view.id), release: () => this.releaseSharedReader(identity.workloadId, view.id) }`.
   - Implement `releaseSharedReader(workloadId, viewId)`:
     - Called when a judge's `lease.release()` runs or from `local.confirmClosed()`.
     - Only marks `shared_view_released = 1` once `group_pid IS NULL` (for local workloads, `confirmClosed` enforces process-group emptiness first; for injected/non-local test callers with no `workflow_repository_local_owners` row, track in-memory reader refcount!).
     - Calls `scheduleSharedViewCleanup(digest)` if `ownership.canRemoveSharedView(viewId)` is true.
   - Implement `scheduleSharedViewCleanup(digest)` and `drainSharedView(viewId)`:
     - Reuses the existing verified native directory-removal worker (`drainReaderLease` / `nativePlanFiles`) to remove `objects/` and `shallow` relative to the held verified directory fd, sync parent, confirm `confirmSharedViewDeleted`, release the single `RepositoryArtifactStorage` charge, and call `scheduleDigestCleanup(digest)`.
   - Update `service.release(submissionId)` and `store.releaseUnusedRepositoryClaims(runId)` integration so releasing the last submission claim for a digest triggers `scheduleSharedViewCleanup(digest)` in addition to `scheduleDigestCleanup(digest)`.
   - Update `reconcile(mode)` to account for surviving `workflow_repository_shared_views` charges, clean up abandoned `creating`/`releasing` or zero-claim/zero-reader `ready` views, and leave legacy `lease_id` recovery untouched.

4. **Local workload launch gate & closure (`src/server/workflows/persona-workload/local-ownership.ts`):**
   - In `runProvider` (`onSupervisorReady`, line 110): accept either legacy `lease_id IS NOT NULL AND lease_cleanup_claimed=0 AND lease_deleted=0` OR shared `(shared_view_id IS NOT NULL AND shared_view_released=0)`.
   - In `confirmClosed(id, service)`: after confirming the provider process group is empty and removing the private `mission-repository-workload-*` home, if `row.shared_view_id` is set, call `service.releaseWorkloadSharedView(id)` (which marks `shared_view_released = 1` and schedules shared-view cleanup if claims and readers are now zero); if legacy `row.lease_id` is set, keep calling `service.releaseLocalLease(...)`.

5. **Tests:**
   - Create `test/workflow-repository-shared-view.test.ts` covering all concurrency, lifecycle, storage, and crash-recovery behaviors below.
   - Verify existing `test/workflow-repository-artifact*.test.ts` and `test/workflow-reviewed-repository-cleanup.test.ts` continue to pass (updating any test that directly inspects `workflow_repository_local_owners.lease_id` if needed).

## 6. Data, API, and Compatibility Details

- **Database upgrade:** Strictly additive (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `addColumn`). Existing databases open and upgrade cleanly.
- **Pre-upgrade in-flight rows:** Rows with `lease_id IS NOT NULL` keep flowing through `releaseLocalLease` and legacy `reconcile()`. No data migration or destructive drop of `lease_id` is needed.
- **No external API or UI contract changes** in Phase 1; `RepositoryViewLease` and `RepositoryViewDescriptor` wire shapes stay identical.

## 7. Tests and Verification Commands

Add/verify focused test cases in `test/workflow-repository-shared-view.test.ts`:
1. **Single-flight reuse & per-waiter attachment:** 3 concurrent `materialize()` calls for the same digest invoke `verifyPublished` / write loose objects exactly **once**, return the same `objectDirectory`, hold 1 `RepositoryArtifactStorage` charge, record `shared_view_id = view.id` and `shared_view_released = 0` on `workflow_repository_local_owners` for **all 3** callers (initiator and both single-flight waiters) so every caller passes `LocalRepositoryWorkloadOwnership.runProvider`'s launch gate, and succeed under parallel `repositoryGit` (`cat-file`, `diff-tree`, `ls-tree`) reads.
2. **Caller abort isolation:** Aborting 1 of 2 concurrent waiters during single-flight creation rejects only the aborted caller (without attaching a dangling `shared_view_id` row) while the remaining waiter receives the completed shared view and attaches cleanly; aborting all waiters cleans up the `creating` directory.
3. **Warm across stages, cleaned between rounds:** Releasing all Stage 2 readers while the submission claim is `active` retains the shared view on disk (Stage 3 reuses it with zero re-materialization); calling `release(submissionId)` / `releaseUnusedRepositoryClaims` once readers settle deletes the shared view directory and digest and returns `RepositoryArtifactStorage` temporary bytes to 0.
4. **Storage pressure:** 3 concurrent readers on a snapshot whose loose objects occupy ~40% of `temporaryLimit` succeed with a shared view (where per-judge leases would throw `artifact_storage_limit`).
5. **Startup/crash reconciliation:** Abandoned `creating` views, interrupted `releasing` receipts, and zero-claim `ready` views are verified and deleted on `reconcile("startup")`, while active-claim views stay intact and legacy `lease_id` rows still recover cleanly.

Run:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/workflow-repository-shared-view.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-repository-artifact.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-repository-artifact-cleanup.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-repository-artifact-migration.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-repository-artifact-supervisor.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-reviewed-repository-cleanup.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

## 8. Merge and Exit Criteria

- All shared-view unit/integration tests and existing repository-artifact tests pass.
- `npm run typecheck`, `npm run lint`, and `npm run konsistent` pass with zero errors.
- No regressions in Local Inspector or custom Persona repository workloads.
- `leases/` contains at most one shared materialized directory per active digest and returns to zero directories and zero temporary byte charges once a round's claims and readers release.

## 9. Downstream Handoff

- **Phase 3** may rely on `WorkflowRepositoryArtifactService.materialize()` performing lazy 1x-per-round single-flight materialization per digest (with every concurrent caller attaching its own `shared_view_id`) and automatically tearing down shared views when `releaseUnusedRepositoryClaims()` releases a round's claims.
- Downstream phases must **not** write to `lease.objectDirectory`, must **not** drop legacy `lease_id` columns on `workflow_repository_local_owners`, and must keep `RepositoryViewLease` cleanup wired through `lease.release()` / `local.confirmClosed()`.

## 10. Cross-Phase Audit Record

- **Audit vs. Source Plan:** Satisfies Decisions 4 and 5 (one shared, refcounted read-only materialized object directory per digest, lazily materialized on first reader, warm across stages within a round, cleaned up between review rounds).
- **Audit vs. Phase 2:** Zero file overlap (`db.ts`, `repository-artifact/*`, `local-ownership.ts`, `store.ts` vs. `repository-review.ts`, `engine.ts`, `prompt.ts`). Safe to execute and merge in parallel.
- **Audit vs. Phase 3:** `releaseUnusedRepositoryClaims()` hook directly supports Phase 3's mid-round flag-OFF claim release as well as normal between-round teardown across all 6 built-in workflows.
- **PR Review Reconciliation (GitHub Inspector):** Clarified in Step 3 and Test 1 that every resolved caller (initiator, every single-flight waiter, and reuse callers) re-checks its request, re-verifies shared-view identity, and attaches its own `workloadId` via `attachWorkloadSharedView` before receiving a `RepositoryViewLease`, ensuring all concurrent judges satisfy `LocalRepositoryWorkloadOwnership.runProvider`'s launch gate.
