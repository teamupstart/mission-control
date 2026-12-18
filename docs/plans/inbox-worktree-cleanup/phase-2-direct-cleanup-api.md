# Phase 2: Snapshot-Bound Direct Cleanup API & Edge-Class Removers

## 1. Outcome and Value

Deliver the complete, safe, snapshot-bound backend cleanup route (`POST /api/worktrees/inbox-cleanup`) capable of directly cleaning up **every** removable worktree class flagged by automatic cleanup, including closing the three backend gaps discovered during investigation (`registered-leftover`, `unknown-repository`, and stuck `holding-entry` manifests). Every operation honors hard safety guards (live process occupancy, active running tasks, canonical path containment, symlink safety, and snapshot-bound fixed `itemIds[]`).

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisite:** Phase 1 ([phase-1-sweep-projection-and-contracts.md](phase-1-sweep-projection-and-contracts.md)).
- **Concurrency:** Independent of Phase 3; Phases 2 and 3 may execute and merge concurrently in either order.
- **Repository:** `mission-control` only.

## 3. Scope and Explicit Non-Goals

### In Scope
- Direct non-holding disposal option on `TaskManager.reclaim(id, { bypassHolding?: boolean })` (`src/server/tasks.ts`) so manual Inbox overrides remove/reset dirty or unpushed task checkouts immediately instead of routing through the 3-day holding area.
- `WorktreeHolding.forcePurge(id)` (`src/server/worktrees/holding.ts`) serialized on the holding chain to clean up stuck `moving`/`restoring`/`purging` entries safely (best-effort `git worktree remove --force` + `prune` when readable, unconditional symlink-safe `removeTree` of content, and manifest cleanup).
- Domain-owned direct removal primitives (safety checks stay inside their existing domain authorities rather than being duplicated in `inbox-cleanup.ts`; Settings > Worktrees UI and its existing preview/execute routes remain unchanged in Phase 2 and can wire into these same domain methods in a follow-up):
  - **`WorktreeLeftovers` (`src/server/worktrees/leftovers.ts`):** Add direct internal methods reusing its existing canonical root containment (`WORKTREES_DIR` / `CHECK_WORKTREES_DIR`), ownerlessness (`tasks`, `checkOwned`, `managedOwned`, `pools`, `slots`), and occupancy checks:
    - `removeDirectLeftover`: direct non-archive removal of `leftover` folders via symlink-safe `removeTree`.
    - `removeRegisteredLeftover`: unlocks if locked (`git -C <repoRoot> worktree unlock <path>`) and runs `git -C <repoRoot> worktree remove --force <path>` (with containment-verified `removeTree` + `git worktree prune` fallback if admin metadata is broken).
    - `removeUnknownRepositoryLeftover`: strict canonical containment directly inside `WORKTREES_DIR` or `CHECK_WORKTREES_DIR`, ownerless and zero occupancy, then symlink-safe `removeTree`.
  - **`WorktreeOperationsService` (`src/server/worktrees/operations.ts`):** Expose direct internal `resetOrDestroySlotForInbox(slotId)` reusing its existing pool-slot occupancy and destroy/return paths without requiring an interactive Settings preview token round-trip.
- Thin snapshot-bound coordinator module `src/server/worktrees/inbox-cleanup.ts` executing `itemIds[]` on `worktreeOperations.exclusive` with `reserveWorktreeCleanup([path])`, delegating each class to its domain owner (`TaskManager`, `WorktreeOperationsService`, `WorktreeLeftovers`, `WorktreeHolding`), enforcing per-item fault isolation (one occupied item never aborts the rest), and finishing with `worktreeSweep.revalidateAttention()` + `registry.emitWorktreeCleanupChanged()` + `registry.emitWorktreesChanged()`.
- HTTP route `POST /api/worktrees/inbox-cleanup` in `src/server/routes.ts` guarded by `trustedLoopbackJsonRequest`, `disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)`, and `parseBody(c, InboxWorktreeCleanupRequestSchema)`.
- Focused unit & in-process HTTP route tests in `test/worktree-inbox-cleanup.test.ts`.

### Explicit Non-Goals
- Do NOT implement `POST /api/worktrees/inbox-cleanup/question` or any LLM/Q&A code (owned by Phase 3).
- Do NOT modify Attention Inbox fold, Inbox UI components, or retire static `reports.postNotice` (owned by Phase 4).
- Do NOT add a wildcard `all: true` parameter to the cleanup API (snapshot-bound fixed `itemIds[]` is a hard invariant).

## 4. Repository Findings & Inherited Contracts

- Inherits `InboxWorktreeCleanupRequestSchema`, `InboxWorktreeCleanupResult`, `isInboxCleanableTaskStatus`, deterministic issue IDs, `WorktreeSweep.attentionState()` / `revalidateAttention()`, and `Registry.emitWorktreeCleanupChanged()` from Phase 1.
- `WorktreeOperationsService` (`src/server/worktrees/operations.ts`) already enforces `occupied` and `unknown-occupancy` as non-acknowledgeable hard blockers; Inbox cleanup preserves this exact invariant via `inspectWorktreeOccupancy`.
- `TaskManager.reclaim(id)` (`src/server/tasks.ts#L8660`) already holds `withCleanupReservation`, quiesces any remaining agent, settles scout archives, and tears down primary + attached repo checkouts atomically.
- All HTTP request JSON bodies MUST be parsed through `parseBody` (`src/server/http-body.ts`) per Oxlint rule `repository/parse-request-body`.

## 5. Implementation Steps (Execution Order)

1. **`WorktreeHolding.forcePurge(id)` (`src/server/worktrees/holding.ts`):**
   - Validate `id` against `/^[0-9]+-[0-9a-f]{8}$/` and read manifest inside `this.serialized(...)`.
   - Refuse with `HoldingRefusal` if manifest is missing or in `"held"` state (only stuck `moving` / `restoring` / `purging` entries are force-purged here).
   - Attempt best-effort `git -C <repoRoot> worktree remove --force <content>` and `git worktree prune` if `kind === "checkout"` and `repoRoot` exists; unconditionally remove `<content>` via `this.deps.remove` (which uses symlink-safe `removeTree`) and call `this.drop(entry)`.
2. **Direct disposal option on `TaskManager.reclaim` (`src/server/tasks.ts`):**
   - Add optional `{ bypassHolding?: boolean }` parameter to `reclaim(id, options?)` (default `false` so existing callers keep current behavior).
   - When `bypassHolding: true`, skip checkout holding so dirty/unpushed task worktrees are torn down directly; clear the task's retention row via `deleteTaskWorktreeRetention(id)` once resources are released.
3. **Domain-owned edge-class removers & thin Inbox coordinator (`src/server/worktrees/leftovers.ts`, `operations.ts`, `inbox-cleanup.ts`):**
   - Put all containment, ownerlessness, and occupancy verification inside the existing domain authorities (`WorktreeLeftovers` in `src/server/worktrees/leftovers.ts` for `removeDirectLeftover`, `removeRegisteredLeftover`, `removeUnknownRepositoryLeftover`; `WorktreeOperationsService` in `src/server/worktrees/operations.ts` for `resetOrDestroySlotForInbox`). Do NOT copy containment or ownerless checks into `inbox-cleanup.ts`.
   - Implement `src/server/worktrees/inbox-cleanup.ts` as a thin, testable snapshot-bound coordinator serialized through `worktreeOperations.exclusive(...)`:
     - `cleanTaskCheckout`: reload task from SQLite (`getTask`), refuse `active-task` if `!isInboxCleanableTaskStatus(task.status)` (shared Phase 1 `isTerminalTask` predicate covering `running`, `dispatching`, `hibernated`, `backlog`), check occupancy across all task worktree paths (refuse `occupied` if busy or unknown), call `tasks.reclaim(taskId, { bypassHolding: true })`.
     - `cleanPoolSlot`: reload slot & owning task, refuse `active-task` if owned by a task where `!isInboxCleanableTaskStatus(task.status)` (same shared predicate), and delegate occupancy check + direct slot destroy/return to `worktreeOperations.resetOrDestroySlotForInbox(slotId)`.
     - `cleanLeftover`: reserve path and delegate to `worktreeLeftovers.removeDirectLeftover(root, name)`.
     - `cleanRegisteredLeftover`: reserve path and delegate to `worktreeLeftovers.removeRegisteredLeftover(root, name)` (which re-checks ownerlessness & occupancy, unlocks if locked via `git worktree unlock`, and runs `git worktree remove --force` with containment-verified `removeTree` + `git worktree prune` fallback for broken admin dirs).
     - `cleanUnknownRepository`: reserve path and delegate to `worktreeLeftovers.removeUnknownRepositoryLeftover(root, name)` (strict canonical containment directly under `WORKTREES_DIR` / `CHECK_WORKTREES_DIR`, ownerless & zero occupancy, symlink-safe `removeTree`).
     - `cleanHoldingEntry`: delegate to `holding.forcePurge(holdingId)`.
   - Resolve each requested ID strictly against the current `worktreeSweep.attentionState().issues` snapshot: unknown/already-gone IDs return `code: "not-found"` without throwing or touching unflagged worktrees.
   - After iterating all requested `itemIds`, call `worktreeSweep.revalidateAttention()`, emit `registry.emitWorktreeCleanupChanged(nextState)` and `registry.emitWorktreesChanged()`, and return `{ cleaned, failed, state: nextState }`.
4. **HTTP route (`src/server/routes.ts`):**
   - Add `app.post("/api/worktrees/inbox-cleanup", ...)` right beside existing `/api/worktrees/automatic-cleanup/*` routes:
     - `if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);`
     - `const disabled = disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID); if (disabled) return disabled;`
     - `const parsed = await parseBody(c, InboxWorktreeCleanupRequestSchema); if (!parsed.ok) return parsed.res;`
     - Delegate to `inboxCleanup.run(parsed.data.itemIds)` and return `c.json(result)`.

## 6. Data, API, and Compatibility Details

- `POST /api/worktrees/inbox-cleanup` accepts 1..128 explicit `itemIds`, returns `200 OK` with `{ cleaned, failed, state }` even on partial failures so clients render exact per-item outcomes cleanly.
- Error codes in `failed[]`: `"occupied" | "active-task" | "not-found" | "git-error" | "fs-error"`.
- Existing Settings > Worktrees UI, `LeftoverCheckoutView.removable` flags, preview/execute endpoints, and automatic sweeps remain unchanged in Phase 2 (no Settings UI changes are in scope for this phase; the new domain methods live on `WorktreeLeftovers` and `WorktreeHolding` so a future Settings > Worktrees task can expose them without duplicating safety logic).

## 7. Tests and Verification Commands

- Add `test/worktree-inbox-cleanup.test.ts` (using `tempDir` from `test/temp-root.mjs`, real temp git repos + fake occupancy seams):
  - Rejects cross-site requests (403), disabled feature flag (404), invalid/empty/`>128` payloads (400).
  - Snapshot-bound isolation: passing `[idA]` never touches a concurrently flagged `idB`.
  - Successfully cleans all 6 classes: `task-checkout` (dirty & unpushed), `pool-slot` (quarantined & deleted-task), `leftover` (residue with local files), `registered-leftover` (dirty + locked Git registration), `unknown-repository` (containment verified), and `holding-entry` (`forcePurge` on stuck `purging`/`moving` manifest).
  - Hard safety refusals: refuses `active-task` for every non-terminal task status (`running`, `dispatching`, `hibernated`, `backlog`) on both `task-checkout` and `pool-slot`, refuses `occupied` and `unknown-occupancy` processes, refuses path-escape / symlink attempts.
  - Partial failure: when 1 of 3 items is occupied, the other 2 clean up, `state.issues` drops those 2 immediately, and `failed` reports the occupied item cleanly.
- Verification commands:
  ```sh
  node --test --import ./test/setup-state.mjs --import tsx test/worktree-inbox-cleanup.test.ts test/worktree-holding.test.ts
  npm run typecheck
  npm run lint
  npm run konsistent
  ```

## 8. Merge and Exit Criteria

- All 6 worktree classes are directly cleanable through `POST /api/worktrees/inbox-cleanup`.
- All hard safety guards (active task, live occupancy, path containment, snapshot-bound IDs) are pinned by tests.
- Focused tests, `typecheck`, `lint`, and `konsistent` pass cleanly.

## 9. Downstream Handoff

- **Phase 4** calls `POST /api/worktrees/inbox-cleanup` with `{ itemIds }` from both **Clean up selected** (checked IDs) and **Clean up all flagged** (all `issue.cleanable` IDs currently rendered on the card) and renders `result.failed` inline while relying on SSE (`worktree_cleanup_changed`) / `result.state` for live updates and auto-withdrawal.

## 10. Cross-Phase Audit Record

- **Audit check 1 (Parallelism with Phase 3):** Confirmed zero file overlap with Phase 3 outside registering one isolated route handler in `src/server/routes.ts`.
- **Audit check 2 (Oxlint compliance):** Explicitly uses `parseBody` (`repository/parse-request-body`) and `tempDir` (`repository/test-temp-dirs`).
