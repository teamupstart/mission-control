# Phase 1: Foundation Contracts, Structured Sweep Projection & Live SSE State

## 1. Outcome and Value

Establish the shared browser-safe data contracts, persisted `WorktreeCleanupAttentionState`, structured per-worktree issue projection (with task/PR metadata and bounded read-only file/commit previews), cheap mutation-driven re-validation, and live SSE state propagation across daemon and browser. After this phase merges, the daemon continuously maintains and broadcasts rich, truthful per-worktree attention records without breaking or retiring the existing static `postNotice` report yet, unblocking Phases 2 and 3 to execute in parallel.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisite:** Planning PR merge (`docs/plans/inbox-worktree-cleanup/*` on `main`).
- **Repository:** `mission-control` only.

## 3. Scope and Explicit Non-Goals

### In Scope
- Browser-safe shared types & Zod schemas in `src/shared/worktree-automatic-cleanup.ts`:
  - `WorktreeCleanupTargetKind`, `WorktreeCleanupOwnership`, `WorktreeCleanupRiskFlag`, `WorktreeBlockingFile`, `WorktreeUnpushedCommit`, `WorktreeCleanupIssue`, `WorktreeCleanupQaExchange`, `WorktreeCleanupAttentionState`, `EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE`, and shared predicate `isInboxCleanableTaskStatus(status)` (delegating to `isTerminalTask` from `src/shared/task-status.ts`).
  - HTTP request/response schemas & types for Phases 2 and 3 (`InboxWorktreeCleanupRequestSchema`, `InboxWorktreeCleanupResult`, `InboxWorktreeQuestionRequestSchema`, `InboxWorktreeQuestionAccepted`).
  - Backward-compatible optional `attention` field on `SweepStateSchema`.
- `ServerEvent` addition `{ type: "worktree_cleanup_changed"; state: WorktreeCleanupAttentionState }` in `src/shared/types.ts`.
- `WorktreeHolding.listStuck()` in `src/server/worktrees/holding.ts` exposing individual stuck manifests (`moving`, `restoring`, `purging`) rather than only integer totals.
- Structured `WorktreeCleanupIssue[]` projection in `src/server/worktrees/automatic-cleanup.ts` and `src/server/worktrees/automatic-cleanup-daemon.ts`, including:
  - Joining `task-checkout` and `pool-lease` items to `Task` (task title, status, `completed: status === "done"`, `active: isActiveTask(status)`, `terminal: isTerminalTask(status)`, sessionId, PR URL/number/state, repo name/root, branch, `checkoutCount`, disk bytes).
  - Honest `deleted-task` and `unowned` ownership for orphaned slots, `leftover`, `registered-leftover`, `unknown-repository`, and `holding-entry`.
  - Bounded read-only file/commit preview collection (`blockingFiles` <= 10, `unpushedCommits` <= 5 per issue, with a short per-worktree timeout and symlink-safe reads).
  - `WorktreeSweep` attention state methods: `attentionState()`, `revalidateAttention()`, `beginQuestion(...)`, `completeQuestion(...)`, `clearPendingQuestion()`, and `clearStalePendingOnBoot()`.
- Live wiring in `src/server/registry.ts` (`setWorktreeCleanupAttentionReader(fn)` so `snapshot().worktreeCleanupAttention` always reads live state from `WorktreeSweep` with no duplicate shadow copy, `emitWorktreeCleanupChanged(state)` to broadcast SSE updates, and `invalidatesReportCounts` case) and `src/server/index.ts` (clearing stale `pendingQuestion` on boot, registering the reader on `Registry`, and triggering cheap `revalidateAttention()` on worktree/task mutations).
- Exhaustive `ServerEvent` handling in `src/web/useEventStream.ts` (storing `worktreeCleanupAttention` from `snapshot` and `worktree_cleanup_changed`).
- Focused unit tests in `test/worktree-automatic-cleanup.test.ts` (and `test/worktree-holding.test.ts`).

### Explicit Non-Goals
- Do NOT implement `POST /api/worktrees/inbox-cleanup` or any new destructive worktree removers (owned by Phase 2).
- Do NOT implement `POST /api/worktrees/inbox-cleanup/question`, the deep Q&A inspector, or `"worktree-cleanup-qa"` in `LLM_JOB_IDS` (owned by Phase 3).
- Do NOT add `worktree_cleanup` to `foldAttention()`, do NOT add `worktreeCleanup` to `INBOX_CATEGORIES`, do NOT retire `reports.postNotice`, and do NOT build UI cards (all owned by Phase 4).

## 4. Repository Findings & Inherited Contracts

- `ServerEvent` lives in `src/shared/types.ts` (line 4240), not `src/shared/protocol.ts`.
- `src/web/useEventStream.ts` enforces exhaustive handling of every `ServerEvent`; adding `worktree_cleanup_changed` requires updating `useEventStream.ts` in this same phase so `npm run typecheck` stays green.
- `src/server/registry.ts#L1233` (`invalidatesReportCounts`) controls desktop tray/dock count recomputation; adding `case "worktree_cleanup_changed": return featureEnabled(INBOX_TITLE_BAR_FLAG_ID);` prepares daemon badge updates cleanly.
- `WorktreeSweep` reads/writes `SweepState` via `APP_CONFIG_ENTRIES.worktreeSweep` (`readSweepState`). Adding `attention: WorktreeCleanupAttentionStateSchema.default(...)` preserves backward compatibility with existing stored `SweepState` JSON blobs.
- `TaskManager.reclaim(taskId)` tears down all attached repo worktrees for a task atomically (`src/server/worktrees/operations.ts#L922-L926`), so retention-blocked tasks project as one `task:<taskId>` issue with `checkoutCount`.

## 5. Implementation Steps (Execution Order)

1. **Shared schemas, predicate & types (`src/shared/worktree-automatic-cleanup.ts`):**
   - Define deterministic issue ID helpers (`taskCleanupIssueId`, `slotCleanupIssueId`, `leftoverCleanupIssueId`, `registeredCleanupIssueId`, `unknownRepoCleanupIssueId`, `holdingCleanupIssueId`).
   - Export the single shared cleanability predicate `isInboxCleanableTaskStatus(status: TaskStatus): boolean` returning `isTerminalTask(status)` (imported from `./task-status.ts`), so both server guards and UI rows agree on all 7 `TaskStatus` values (`done`, `failed`, `cancelled` are cleanable; `running`, `dispatching`, `hibernated`, `backlog` are not).
   - Add Zod schemas for `WorktreeBlockingFile`, `WorktreeUnpushedCommit`, `WorktreeCleanupIssue` (bounding `blockingFiles` to 10, `unpushedCommits` to 5, `reason` to 200 chars), `WorktreeCleanupQaExchange` (max 5 in `qaHistory`), `WorktreeCleanupAttentionState` (max 128 issues), `InboxWorktreeCleanupRequestSchema`, and `InboxWorktreeQuestionRequestSchema`.
   - Extend `SweepStateSchema` with defaulted `attention` field and confirm `readSweepState({})` and legacy blobs without `attention` parse cleanly.
2. **SSE contract (`src/shared/types.ts`):**
   - Import `WorktreeCleanupAttentionState` and add `{ type: "worktree_cleanup_changed"; state: WorktreeCleanupAttentionState }` to `ServerEvent`.
   - Add `worktreeCleanupAttention: WorktreeCleanupAttentionState` to the snapshot wire type if typed there.
3. **Holding stuck manifest listing (`src/server/worktrees/holding.ts`):**
   - Export `StuckHoldingEntry` (`id`, `kind`, `class`, `originalPath`, `repoRoot`, `bytes`, `state: "moving" | "restoring" | "purging"`).
   - Add `listStuck(): Promise<StuckHoldingEntry[]>` reading `this.manifests(true)` filtered to `state !== "held"`.
4. **Shared read-only Git inspection helper (`src/server/worktrees/cleanup-preview-facts.ts`):**
   - Create the single read-only Git helper module (reused by both Phase 1 sweep previews and Phase 3 Q&A) encapsulating `isolatedGitEnvironment()`, `--no-optional-locks`, `-c core.fsmonitor=false`, and configurable timeout/limit options:
     - `runReadOnlyWorktreeGit(path, args, { timeoutMs })`: shared hardened read-only Git executor.
     - `inspectWorktreeStatus(path, { limit, timeoutMs })`: runs `git status --porcelain=v1 -uall` (checkout-relative paths only, never absolute paths) or top-level non-Git residue listing; Phase 1 calls it with `limit: 10, timeoutMs: 5_000`.
     - `inspectUnpushedCommits(path, { limit, includeStat, timeoutMs })`: runs `git log --format=%h%x09%s HEAD --not --remotes=origin` (the exact same `HEAD --not --remotes=origin` rule `worktreeReturnBlocker` uses in `src/server/git/worktree-return-safety.ts#L157`) with total count; Phase 1 calls it with `limit: 5, includeStat: false, timeoutMs: 5_000`.
   - Fail open (empty arrays) on error or timeout so sweeps never stall or fail.
5. **Sweep issue projection & attention state methods (`src/server/worktrees/automatic-cleanup.ts`, `automatic-cleanup-daemon.ts`):**
   - Capture every `needsOperator` item during `classifyOwnedCheckouts`, `planLeftovers`, `planRegisteredLeftovers`, and `holding.listStuck()` into structured `WorktreeCleanupIssue` entries (preserving `detectedAt` from prior state for unchanged IDs).
   - Compute `cleanable = ownership.kind !== "task" || isInboxCleanableTaskStatus(ownership.taskStatus)` (matching server cleanup guards 1:1 across `running`, `dispatching`, `hibernated`, and `backlog`) and `defaultSelected = cleanable && ownership.kind === "task" && ownership.completed`.
   - Implement `attentionState()`, `revalidateAttention()` (verifying live tasks, slots, paths, and stuck holding entries without running a full Git fetch sweep; when `issues` reaches 0, immediately clearing `qaHistory = []`, `savedSelectedIds = null`, and `pendingQuestion = null`; when `issues.length > 0` while `pendingQuestion !== null`, preserving `pendingQuestion` and pruning `savedSelectedIds` to surviving cleanable IDs), `beginQuestion(...)`, `completeQuestion(exchange)` (idempotent against concurrent cleanup: first re-validating live issues; if `issues.length === 0` or `pendingQuestion === null` or `pendingQuestion.id !== exchange.id`, returning as a no-op without appending `qaHistory` or bumping `resurfaceRevision`; otherwise intersecting `exchange.inspectedIds` with surviving issue IDs and `savedSelectedIds` with surviving cleanable issue IDs, appending to `qaHistory` capped at 5, clearing `pendingQuestion`, and incrementing `resurfaceRevision`), `clearPendingQuestion()`, and `clearStalePendingOnBoot()`.
   - Keep existing `this.deps.notice(...)` intact in Phase 1 (retired in Phase 4).
6. **Registry & daemon wiring (`src/server/registry.ts`, `src/server/index.ts`):**
   - Keep `WorktreeSweep` as the **single source of truth** (do NOT store a second copy of `WorktreeCleanupAttentionState` on `Registry`). Add `setWorktreeCleanupAttentionReader(read: () => WorktreeCleanupAttentionState)` on `Registry` so `Registry.snapshot()` reads live state from `WorktreeSweep` on every snapshot (returning `EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE` when `automatic-worktree-cleanup` is disabled or no reader is registered), add `emitWorktreeCleanupChanged(state)` to broadcast SSE updates, and add `case "worktree_cleanup_changed"` to `invalidatesReportCounts`.
   - On daemon startup in `src/server/index.ts`, call `worktreeSweep.clearStalePendingOnBoot()`, register `registry.setWorktreeCleanupAttentionReader(() => worktreeSweep.attentionState())`, and subscribe to `worktrees_changed` (non-`automatic_cleanup` source) and task updates/removals to trigger debounced `worktreeSweep.revalidateAttention()` followed by `registry.emitWorktreeCleanupChanged(nextState)`.
7. **Browser SSE receiver (`src/web/useEventStream.ts`):**
   - Read `worktreeCleanupAttention` from initial `snapshot` (defaulting to `EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE`) and update state on `case "worktree_cleanup_changed":`.
   - Expose `worktreeCleanupAttention` from `useEventStream`.

## 6. Data, API, and Compatibility Details

- Persisted `app_config` key `worktreeSweep` stays backward-compatible via Zod defaults (`EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE`).
- `WorktreeCleanupIssue.path` is never logged to console/telemetry (preserve existing path-free structured log discipline).
- `blockingFiles[].path` is strictly checkout-relative.
- When `automatic-worktree-cleanup` feature flag is off, `Registry.snapshot()` exposes `EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE`.

## 7. Tests and Verification Commands

- Add/extend unit tests:
  - `test/worktree-automatic-cleanup.test.ts`: structured projection across all 6 target kinds, task/PR enrichment, `defaultSelected` strictly for completed tasks, `cleanable: false` for every non-terminal task status (`running`, `dispatching`, `hibernated`, `backlog`) via `isInboxCleanableTaskStatus`, bounded `blockingFiles`/`unpushedCommits` (against `HEAD --not --remotes=origin`), `revalidateAttention()` dropping externally resolved items and clearing `qaHistory`/`pendingQuestion`/`savedSelectedIds` at 0, `beginQuestion`/`completeQuestion` idempotency (no-op when all issues cleared while pending; `inspectedIds` and `savedSelectedIds` intersected when a subset is removed while pending), `clearStalePendingOnBoot()`, `Registry.snapshot()` reflecting live `WorktreeSweep` state after cleanup and during a pending question, and backward-compatible `readSweepState`.
  - `test/worktree-holding.test.ts`: `listStuck()` returning `moving`, `restoring`, `purging` entries and excluding `held`.
- Verification commands:
  ```sh
  node --test --import ./test/setup-state.mjs --import tsx test/worktree-automatic-cleanup.test.ts test/worktree-holding.test.ts
  npm run typecheck
  npm run lint
  npm run konsistent
  ```

## 8. Merge and Exit Criteria

- All new shared schemas and types compile with zero `node:` imports in `src/shared/`.
- `useEventStream.ts` handles `worktree_cleanup_changed` exhaustively.
- All focused unit tests, `typecheck`, `lint`, and `konsistent` pass.
- Existing automatic cleanup tests and `postNotice` behavior remain green with zero regressions.

## 9. Downstream Handoff

- **Phases 2, 3, and 4** rely on:
  - Exact ID prefixes (`task:`, `slot:`, `leftover:`, `registered:`, `unknown:`, `holding:`).
  - Shared `isInboxCleanableTaskStatus(status)` predicate and shared read-only Git helper `src/server/worktrees/cleanup-preview-facts.ts` (`runReadOnlyWorktreeGit`, `inspectWorktreeStatus`, `inspectUnpushedCommits` using `HEAD --not --remotes=origin`).
  - Exact request/response schemas (`InboxWorktreeCleanupRequestSchema`, `InboxWorktreeQuestionRequestSchema`, `WorktreeCleanupAttentionState`).
  - Exact `WorktreeSweep` methods (`attentionState`, `revalidateAttention`, `beginQuestion`, `completeQuestion`, `clearPendingQuestion`) as the single source of truth read by `Registry.snapshot()`, plus `Registry.emitWorktreeCleanupChanged`.
  - `useEventStream().worktreeCleanupAttention`.
- Later phases must NOT rename or break these ID formats or persisted `SweepState.attention` keys.

## 10. Cross-Phase Audit Record

- **Audit check 1 (ServerEvent location):** Corrected `plan.md` reference from `src/shared/protocol.ts` to `src/shared/types.ts` (line 4240) and pulled `useEventStream.ts` exhaustive handler into Phase 1 so Phase 1 passes `npm run typecheck`.
- **Audit check 2 (No dead settings UI):** Deferred `worktreeCleanup` Inbox category (and `CATEGORY_GAP_PHRASE`) to Phase 4, and `worktree-cleanup-qa` LLM job registration to Phase 3, so Phase 1 exposes zero inert settings toggles.
- **Audit check 3 (Post-notice continuity):** Kept static `reports.postNotice` active through Phase 1 so operators keep receiving cleanup notices until Phase 4 flips on the live Inbox UI.
