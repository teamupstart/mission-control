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
- New backend direct removers (shared cleanly with `WorktreeOperationsService` / `LeftoverManager` so Settings > Worktrees can reuse them):
  - **`registered-leftover`:** Re-verify ownerless & zero occupancy, unlock if locked (`git -C <repoRoot> worktree unlock <path>`), run `git -C <repoRoot> worktree remove --force <path>` (with containment-verified `removeTree` + `git worktree prune` fallback if admin metadata is broken).
  - **`unknown-repository`:** Verify strict canonical containment directly inside `WORKTREES_DIR` or `CHECK_WORKTREES_DIR`, confirm ownerless & zero occupancy, and remove via symlink-safe `removeTree`.
  - **Direct `leftover` & `pool-slot`:** Direct non-archive removal of `leftover` folders and direct destroy/return of quarantined or deleted-task `pool-slot` entries without requiring an interactive Settings preview token round-trip.
- New dispatcher module `src/server/worktrees/inbox-cleanup.ts` implementing snapshot-bound batch execution over `itemIds[]` on the cleanup queue (`worktreeOperations.exclusive`) with `reserveWorktreeCleanup([path])`, per-item fault isolation (one occupied item never aborts the rest), and immediate `worktreeSweep.revalidateAttention()` + `registry.emitWorktreeCleanupChanged()` + `registry.emitWorktreesChanged()`.
- HTTP route `POST /api/worktrees/inbox-cleanup` in `src/server/routes.ts` guarded by `trustedLoopbackJsonRequest`, `disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)`, and `parseBody(c, InboxWorktreeCleanupRequestSchema)`.
- Focused unit & in-process HTTP route tests in `test/worktree-inbox-cleanup.test.ts`.

### Explicit Non-Goals
- Do NOT implement `POST /api/worktrees/inbox-cleanup/question` or any LLM/Q&A code (owned by Phase 3).
- Do NOT modify Attention Inbox fold, Inbox UI components, or retire static `reports.postNotice` (owned by Phase 4).
- Do NOT add a wildcard `all: true` parameter to the cleanup API (snapshot-bound fixed `itemIds[]` is a hard invariant).

## 4. Repository Findings & Inherited Contracts

- Inherits `InboxWorktreeCleanupRequestSchema`, `InboxWorktreeCleanupResult`, deterministic issue IDs, `WorktreeSweep.attentionState()` / `revalidateAttention()`, and `Registry.emitWorktreeCleanupChanged()` from Phase 1.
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
3. **Direct edge-class removers (`src/server/worktrees/inbox-cleanup.ts` + hooks in `operations.ts` / `leftovers.ts`):**
   - Implement clean, testable per-target handlers inside `src/server/worktrees/inbox-cleanup.ts`, serialized through `worktreeOperations.exclusive(...)`:
     - `cleanTaskCheckout`: reload task from SQLite (`getTask`), refuse `active-task` if `!isTerminalTask(task.status)`, check occupancy across all task worktree paths (refuse `occupied` if busy or unknown), call `tasks.reclaim(taskId, { bypassHolding: true })`.
     - `cleanPoolSlot`: reload slot & owning task, refuse `active-task` if owned by an active task, check occupancy, run direct slot destroy/return through `worktreeOperations` / `WorktreeManager`.
     - `cleanLeftover`: verify canonical path containment under `WORKTREES_DIR` / `CHECK_WORKTREES_DIR`, confirm ownerless, check occupancy, reserve path, call `removeTree`.
     - `cleanRegisteredLeftover`: confirm ownerless & zero occupancy, reserve path, inspect `git worktree list --porcelain` for lock state, run `git worktree unlock` if locked, run `git worktree remove --force` (with containment-verified `removeTree` + `git worktree prune` fallback for broken admin dirs).
     - `cleanUnknownRepository`: verify canonical path containment directly under `WORKTREES_DIR` or `CHECK_WORKTREES_DIR` (reject symlinks, `..`, or external paths), confirm ownerless & zero occupancy, reserve path, call `removeTree`.
     - `cleanHoldingEntry`: call `holding.forcePurge(holdingId)`.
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
- Existing Settings > Worktrees preview/execute flows and automatic sweeps remain 100% unchanged.

## 7. Tests and Verification Commands

- Add `test/worktree-inbox-cleanup.test.ts` (using `tempDir` from `test/temp-root.mjs`, real temp git repos + fake occupancy seams):
  - Rejects cross-site requests (403), disabled feature flag (404), invalid/empty/`>128` payloads (400).
  - Snapshot-bound isolation: passing `[idA]` never touches a concurrently flagged `idB`.
  - Successfully cleans all 6 classes: `task-checkout` (dirty & unpushed), `pool-slot` (quarantined & deleted-task), `leftover` (residue with local files), `registered-leftover` (dirty + locked Git registration), `unknown-repository` (containment verified), and `holding-entry` (`forcePurge` on stuck `purging`/`moving` manifest).
  - Hard safety refusals: refuses `active-task` (`running`/`dispatching`), refuses `occupied` and `unknown-occupancy` processes, refuses path-escape / symlink attempts.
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
