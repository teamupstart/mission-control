# Actionable Automatic Worktree Cleanup in the Attention Inbox

## Executive Summary

Automatic worktree cleanup currently surfaces operator-blocking skips in the Attention Inbox as a static Markdown report (`Worktree cleanup needs you`) containing only aggregated counts and sanitized reason strings (for example, `- 3 x its branch has unpushed commits`). Operators cannot see which tasks own those worktrees, whether those tasks are completed or incomplete, what files or commits are blocking cleanup, or clean them up without leaving the Inbox for Settings > Worktrees. Some skipped classes (such as dirty or locked registered leftovers) currently have no manual cleanup button in Settings > Worktrees at all, and the static report never withdraws itself once the underlying worktrees are cleaned up.

This plan replaces that static report with a **dedicated live Attention Inbox item** (`worktree_cleanup`) under **To answer** (counted in `asks`), rendered as a **Compact Triage Table** with three direct actions: **Clean up selected**, **Clean up all flagged**, and **Respond with question**. Every flagged worktree shows its associated task name, explicit completion status (Completed / Failed / Cancelled / Active / Unowned), PR state when present, repository/branch/size, the concise reason automatic cleanup skipped it, and expandable bounded lists of blocking files and unpushed commits (zero LLM tokens). When an operator wants deeper context (for example, what an untracked file or unpushed commit contains, or whether it looks safe to delete), they can type a freeform question in the card's composer; **Respond with question** illuminates immediately, temporarily clears/advances the card out of **To answer** while the daemon runs read-only Git/FS inspection and a fast daemon LLM job (`worktree-cleanup-qa`), and then resurfaces the card in **To answer** with the requested detail attached inline and checkbox selections preserved.

---

## Adopted Design Decisions

Every product, UX, safety, and architecture boundary below was settled directly with the operator across Interview Rounds 1 and 2, Plan Review 1, and the Q&A Follow-up Round:

| Decision | Settled Answer |
| --- | --- |
| **Inbox representation & badge counting** | Dedicated live Inbox item in **To answer** (counts in `asks` badge), replacing the static `postNotice` Markdown report. |
| **UI layout & card grouping** | **Variant B: Compact Triage Table** - one consolidated Inbox card with an aligned 5-column table (`Sel`, `Task / Worktree`, `Task Status`, `Why Automatic Cleanup Skipped`, `Size`), quick-select links, and color-coded left row accents. |
| **Disposal semantics** | Direct removal/reset (matches existing Task "Clean up" and Settings "Destroy"), without routing manual Inbox overrides through the 3-day holding area. |
| **Confirmation UX** | **No second confirmation click.** Display clear inline red warning text describing permanent deletion/reset implications; clicking Clean up executes immediately. |
| **Scope & default checkbox state** | List all `needsOperator` worktrees (tasks + unowned/edge leftovers), **pre-checking only Completed (`done`) tasks** by default. |
| **Edge classes (`registered` leftovers, `unknown-repository`, holding failures)** | Add direct cleanup support for **every** class, including dirty/locked `registered` leftovers, `unknown-repository` folders (with strong red warning), and stuck holding-area entries. |
| **"Clean up all" scope** | Remove **every removable item currently flagged on the card** (snapshot-bound fixed ID list, never removing anything unflagged or newly added after render). |
| **Active / non-terminal task slots** | Show honestly with their non-terminal status badge (`Active · Running`, `Active · Dispatching`, `Hibernated`, or `Backlog`), disabled checkbox, excluded from "Clean up all" via one shared `isInboxCleanableTaskStatus` (`isTerminalTask`) predicate, and a link to open the session / Settings > Worktrees. |
| **Row expand details** | Show bounded untracked/dirty file names and unpushed commit titles (plus worktree path) inline on row expand (zero LLM tokens), alongside the freeform question flow. |
| **Three footer actions & illumination** | **Clean up selected**, **Clean up all flagged (N)**, and **Respond with question** (muted while the question text box is empty; illuminates as primary accent and binds `Cmd+Enter` as soon as the operator types text). |
| **Question answering engine** | Read-only Git/FS inspection + fast daemon LLM job (`worktree-cleanup-qa` in `LLM_JOB_SPECS`, configurable in Settings > Models), with deterministic Git fallback if the model is unavailable. |
| **Q&A card lifecycle** | Submitting a question temporarily clears/advances the card out of **To answer** while investigating (preserving checkbox selections), then resurfaces the card in **To answer** with the answer attached inline. |
| **Q&A inspection scope** | Inspect all flagged worktrees on the card, prioritizing rows named in the question or currently checked for deeper file/diff snippets. |
| **Settings > Inbox category** | Add a dedicated `worktreeCleanup` category toggle in Settings > Inbox (on by default), gated on `automatic-worktree-cleanup`. |
| **Feature flag rollout** | **Explicit operator-approved exception to AGENTS.md's preview-flag rule** (Interview Round 1, review `cd83e62d-be24-40d5-a7d5-088ac604d2cc`): ship directly under the existing default-on `automatic-worktree-cleanup` flag because this replaces that feature's existing Inbox notice. **Rollback story:** (1) per-operator mute via Settings > Inbox > Worktree cleanup (leaves sweeps running), (2) runtime kill switch via disabling `automatic-worktree-cleanup` (returns 404 on both new routes, hides the card and LLM job, and stops sweeps), or (3) reverting Phase 4 alone cleanly restores static `postNotice` notices while leaving Phases 1-3 inert. |

---

## Investigation: How Automatic Worktree Cleanup Works Today

### Current End-to-End Trace

1. **Scheduler & Retention Pass (`src/server/task-worktree-retention.ts`):**
   - `TaskWorktreeRetentionObserver` runs every 6 hours and on targeted nudges (`RETENTION_NUDGE_DELAY_MS = 3s`) after tasks finish, sessions exit, workflows update, or worktree inventory changes.
   - It inspects terminal tasks (`done`, `failed`, `cancelled`) holding worktrees. When a task's native pool slot is clean and published, early return reclaims it immediately; when past the retention window, `windowReturnBlocker` refuses if local changes or unpublished commits exist, recording the reason in `task_worktree_retention.last_error`.
   - At the end of each pass, `afterPass` invokes `worktreeSweep.run(trigger, result.reclaimed)` (`src/server/index.ts#L1017-L1018`).

2. **Four-Class Sweep (`src/server/worktrees/automatic-cleanup.ts` & `automatic-cleanup-daemon.ts`):**
   - `WorktreeSweep.sweep()` gathers `SweepFacts` (`tasks` from registry + durable SQLite lookup for slot owners, `retention` rows, `slots`, `liveSessions`, `reclaimed`, `sizes`) and inspects four classes:
     - **`task-checkout` & `pool-lease` (`classifyOwnedCheckouts`):** Checks retention rows with `row.lastError` matching `OPERATOR_BLOCKER` (`/unpublished|not published|unpushed|tracked change|untracked|uncommitted|hidden change|local work|local commit|archive/i`), quarantined pool slots where `quarantineCategory !== "observation" || activeLeaseId !== null`, and leased pool slots whose owning task row no longer exists.
     - **`check-residue` & `leftover` (`planLeftovers` & `automaticLeftover`):** Lists ownerless directories under `worktrees/` and `check-worktrees/`. Marks `unknown-repository` entries and any `residue`/`orphaned` entry with `local-files` risk as `needsOperator: true`.
     - **Registered leftovers (`planRegisteredLeftovers` & `automaticRegisteredLeftover`):** Proves ownerless directories Git still registers. Marks locked registrations, dirty/unpushed/unfinished-git-op worktrees (`worktreeReturnBlocker`), escaping symlinks (`linkEscaping`), and concurrent changes (`reproveAtMove`) as `needsOperator: true`.
     - **Holding area recovery & purge (`holding.reconcile`, `holding.purgeDue`):** Marks interrupted moves whose `git worktree repair` failed (`recovered.unrepaired`) and held checkouts whose `git worktree remove` failed (`result.failed + recovered.unpurged`) as `needsOperator: true`.

3. **Why Context and Actions Are Lost Today:**
   - `SweepTallies.skip(cls, reason, needsOperator)` aggregates exclusively by `${cls}\0${sanitizeReason(reason)}`, incrementing a counter and discarding `taskId`, `taskTitle`, `taskStatus`, PR metadata, `slotId`, `leftoverId`, `holdingId`, `repoName`, `branch`, `diskBytes`, file/commit details, and `path`.
   - `WorktreeSweep.record()` hashes `[skip.class, skip.reason, skip.count]` into `state.noticeDigest` and calls `reports.postNotice({ title: "Worktree cleanup needs you", body: noticeBody(operator) })` (`src/server/index.ts#L1012`).
   - `ReportManager.postNotice()` (`src/server/reports.ts#L804`) writes a static row into the `reports` SQLite table under `MISSION_CONTROL_REPORT_AUTHOR` (`mission-control`), landing in **To read / Reports** with no cleanup controls, no follow-up Q&A, and no auto-withdrawal.

4. **Backend Cleanup Gaps Found During Investigation:**
   - **Gap 1 - `registered` leftovers:** `LeftoverCheckoutView.removable` is `false` for `kind === "registered"`, so neither Inbox nor Settings > Worktrees can manually remove a dirty or locked registered leftover today.
   - **Gap 2 - `unknown-repository` folders:** Listed with `removable: false` and refused by `WorktreeLeftovers.preview()`.
   - **Gap 3 - Stuck holding-area entries (`unrepaired` / `unpurged`):** `WorktreeHolding` only exposes aggregate integer counts (`unrepaired`, `unpurged`) during `reconcile` and has no operator force-purge method.

---

## Architecture: Before and After

```mermaid
flowchart LR
  subgraph Before["Before (Current)"]
    S1["WorktreeSweep.sweep()"] --> T1["SweepTallies (counts only)"]
    T1 --> R1["reports.postNotice()"]
    R1 --> DB1["reports SQLite table"]
    DB1 --> UI1["Inbox Reports: static Markdown\n(no task names, no actions, no auto-clear)"]
  end

  subgraph After["After (Proposed)"]
    S2["WorktreeSweep.sweep()"] --> P2["WorktreeCleanupAttentionState\n(single source of truth on WorktreeSweep)"]
    P2 --> REG["Registry snapshot reader + SSE\n(reads WorktreeSweep & broadcasts worktree_cleanup_changed)"]
    REG --> FOLD["foldAttention() -> worktree_cleanup\n(To answer / asks, category toggle)"]
    FOLD --> UI2["Compact Triage Table Card\n(checkboxes, expand details, question box)"]
    UI2 -->|"POST /api/worktrees/inbox-cleanup\n(fixed itemIds[])"| API["Direct Cleanup Dispatcher"]
    API --> OWN["Domain Owners\n(TaskManager, Operations, Holding)"]
    OWN -->|"re-project & broadcast"| REG
    UI2 -->|"POST /api/worktrees/inbox-cleanup/question\n(advance card, save selections)"| QA["Read-Only Git/FS Inspector +\nworktree-cleanup-qa LLM Job"]
    QA -->|"attach answer & resurface"| REG
  end
```

### Live State Projection & Synchronization

Rather than minting static notices into `reports`, `WorktreeSweep` maintains a live `WorktreeCleanupAttentionState` (persisted alongside `SweepState` for restart continuity, bounded to at most 128 issues and 5 Q&A exchanges):
- **On sweep completion:** Populates `WorktreeCleanupIssue[]` directly from live `SweepFacts`, `WorktreeLeftoversView`, registered leftover proofs, and `WorktreeHolding.listStuck()`, including bounded read-only file/commit previews (`blockingFiles` up to 10 entries, `unpushedCommits` up to 5 entries per issue, bounded by a short per-worktree read timeout so sweeps stay fast).
- **On mutation / external resolution (`worktrees_changed`, `task_upsert`, `task_remove`, Inbox cleanup completion):** Re-validates currently flagged items against live task rows, slot rows, filesystem existence, and holding manifests, dropping resolved items immediately and emitting `worktree_cleanup_changed` over SSE. When `issues.length === 0`, the daemon clears `qaHistory`, `pendingQuestion`, and `savedSelectedIds`, and the Inbox item **auto-withdraws** immediately.
- **Legacy static report retirement:** Stop calling `reports.postNotice` for automatic worktree cleanup while enabled. On daemon startup, auto-mark prior unread `mission-control` reports titled `"Worktree cleanup needs you"` as read so operators never see duplicate legacy notices.

---

## Shared Data Model & Wire Contract

All new types live in `src/shared/worktree-automatic-cleanup.ts` (browser-safe, Zod-validated, zero `node:` imports).

### Structured Attention Item & State

```ts
export type WorktreeCleanupTargetKind =
  | "task-checkout"       // Terminal task holding disposable/pool checkout(s)
  | "pool-slot"           // Quarantined or deleted-task native pool slot
  | "leftover"            // Ownerless residue/orphaned folder under worktrees/ or check-worktrees/
  | "registered-leftover" // Ownerless directory Git still registers as a worktree
  | "unknown-repository"  // Orphaned directory pointing to an unrecognized repo
  | "holding-entry";      // Holding-area entry stuck in unrepaired/unpurged state

export type WorktreeCleanupOwnership =
  | {
      kind: "task";
      taskId: string;
      taskTitle: string;
      taskStatus: TaskStatus;          // "done" | "failed" | "cancelled" | "running" | "dispatching" | "hibernated" | "backlog"
      completed: boolean;              // true strictly when taskStatus === "done"
      active: boolean;                 // true when isActiveTask(taskStatus)
      terminal: boolean;               // true when isTerminalTask(taskStatus)
      sessionId: string | null;
      prUrl: string | null;
      prNumber: number | null;
      prState: "open" | "merged" | "closed" | null;
    }
  | { kind: "deleted-task"; formerTaskId: string }
  | { kind: "unowned"; origin: "worktrees" | "check-worktrees" | "holding" };

export interface WorktreeBlockingFile {
  /** Git porcelain code ("M", "A", "D", "??") or "local" for non-Git residue. */
  status: string;
  /** Checkout-relative path (never an absolute host path). */
  path: string;
  bytes: number | null;
}

export interface WorktreeUnpushedCommit {
  sha: string;     // 7-char abbreviated commit hash
  subject: string; // bounded <= 120 chars
}

export interface WorktreeCleanupIssue {
  /** Stable deterministic id: task:<taskId> | slot:<slotId> | leftover:<id> | registered:<id> | unknown:<id> | holding:<id>. */
  id: string;
  targetKind: WorktreeCleanupTargetKind;
  sweepClass: SweepClass;
  ownership: WorktreeCleanupOwnership;
  label: string;
  repoName: string | null;
  repoRoot: string | null;
  branch: string | null;
  path: string;
  slotOrdinal: number | null;
  checkoutCount: number;
  diskBytes: number | null;
  /** Concise, human-readable skip reason (sanitized, bounded <= 200 chars). */
  reason: string;
  risks: WorktreeCleanupRiskFlag[];
  /** Bounded read-only preview for row expand (at most 10 files, 5 commits). */
  blockingFiles: WorktreeBlockingFile[];
  blockingFilesTotal: number;
  unpushedCommits: WorktreeUnpushedCommit[];
  unpushedCommitsTotal: number;
  /** True when ownership.kind !== "task" || isInboxCleanableTaskStatus(ownership.taskStatus) (i.e. terminal tasks only; false for running, dispatching, hibernated, and backlog). */
  cleanable: boolean;
  /** True strictly when cleanable && ownership.kind === "task" && ownership.completed. */
  defaultSelected: boolean;
  detectedAt: number;
}

export interface WorktreeCleanupQaExchange {
  id: string;
  question: string;
  answerMarkdown: string;
  /** IDs of worktrees given prioritized deep inspection for this answer. */
  inspectedIds: string[];
  askedAt: number;
  answeredAt: number;
  /** Non-null if the LLM failed and deterministic Git/FS fallback text was returned. */
  fallbackReason: string | null;
}

export interface WorktreeCleanupAttentionState {
  issues: WorktreeCleanupIssue[];
  /** Non-null while a "Respond with question" inquiry is running in the background. */
  pendingQuestion: {
    id: string;
    question: string;
    askedAt: number;
  } | null;
  /** Most recent Q&A exchanges for the current unresolved stretch (newest last, max 5). */
  qaHistory: WorktreeCleanupQaExchange[];
  /** Preserved checkbox selection IDs saved when the operator submitted a question, restored on resurface. */
  savedSelectedIds: string[] | null;
  /** Monotonic counter bumped whenever a new Q&A answer arrives, forcing the card to resurface in To answer. */
  resurfaceRevision: number;
  lastSweepAt: number | null;
}
```

### Multi-Repo Task Handling

`TaskManager.reclaim(taskId)` reclaims a task's primary and all attached repository checkouts atomically (`src/server/worktrees/operations.ts#L922-L926`). A retention-blocked task maps to one `task:<taskId>` issue (`checkoutCount: N`, aggregating blocking files/commits across its blocked checkouts and total disk bytes) so task resources are never half-cleared.

### SSE & Snapshot Contract (`src/shared/types.ts`, `src/server/registry.ts`, `src/web/useEventStream.ts`)

- Add `worktreeCleanupAttention: WorktreeCleanupAttentionState` to the initial SSE `snapshot` payload. `WorktreeSweep` is the **single source of truth**: `Registry.snapshot()` reads live state from `WorktreeSweep` via a registered reader callback (returning `EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE` when `automatic-worktree-cleanup` is disabled), and `Registry.emitWorktreeCleanupChanged(state)` broadcasts updates over SSE without maintaining a second shadow copy on `Registry`.
- Add a new `ServerEvent` variant: `{ type: "worktree_cleanup_changed"; state: WorktreeCleanupAttentionState }`.
- Handle `worktree_cleanup_changed` exhaustively in `src/web/useEventStream.ts` and feed `worktreeCleanupAttention` into `AttentionInput` in both `src/web/App.tsx` and `src/server/inbox-figures.ts` so desktop tray/dock counts match the dashboard 1:1.

---

## Attention Inbox Integration

1. **New `AttentionItem` Kind (`src/shared/inbox/fold.ts`):**
   - Add `kind: "worktree_cleanup"` to `AttentionItem`, `INBOX_SECTION_ORDER` (placed after `parked_finalization`, before `launch_failure`), and `INBOX_CATEGORY_OF_KIND`: `worktree_cleanup: "worktreeCleanup"`.
   - `foldAttention()` emits 1 consolidated `worktree_cleanup` item (adding `1` to `AttentionFold.total` / `asks`) when `worktreeCleanupAttention.issues.length > 0` **and** `worktreeCleanupAttention.pendingQuestion === null`.
   - When `pendingQuestion !== null` (an inquiry is actively running in the background), the item leaves `foldAttention().items` and `total`, so `InboxSplitView` automatically advances to the next Inbox item. The moment the answer lands, `pendingQuestion` returns to `null` and `resurfaceRevision` increments, immediately resurfacing the card in **To answer** with a subtle "Updated with your requested detail" indicator and restoring the operator's saved checkbox selection.
   - `InboxSplitView` (`src/web/lib/inbox-split.ts`) classifies `worktree_cleanup` in group `"answer"` (visible in **All** and **To answer**), with label `"Worktree cleanup"`.

2. **New Inbox Category Setting (`src/shared/inbox/categories.ts`, `src/shared/settings-controls.ts`):**
   - Add `"worktreeCleanup"` to `INBOX_CATEGORIES` (defaults to `true` when absent).
   - Register in `INBOX_CATEGORY_COPY`:
     - `label`: `"Worktree cleanup"`
     - `description`: `"Worktrees automatic cleanup skipped because they need your decision."`
     - `featureFlag`: `AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID`
     - `keywords`: `["worktree", "cleanup", "dirty", "unpushed", "orphan", "disk"]`
   - Automatically integrates with Settings > Inbox, Settings search, and `mission_settings` MCP tool.

3. **Dismissal Semantics (`attentionDismissalKeys`):**
   - `itemId`: `"worktree-cleanup"`.
   - `occurrence`: deterministic hash of `[state.resurfaceRevision, ...sorted(issue.id, issue.reason, issue.cleanable)]`.
   - Dismissing hides the card without removing any worktrees; any new flagged worktree, changed skip reason, or returned Q&A answer changes the occurrence and resurfaces the card automatically.

---

## Backend Cleanup & Question-Answering Contracts

```mermaid
flowchart TD
  Card["Compact Triage Table Card"] -->|"Action 1 or 2:\nClean up selected / Clean up all flagged"| CleanReq["POST /api/worktrees/inbox-cleanup\n{ itemIds: string[] }"]
  Card -->|"Action 3:\nRespond with question"| QaReq["POST /api/worktrees/inbox-cleanup/question\n{ question, itemIds[], selectedIds[] }"]

  subgraph CleanupFlow["Snapshot-Bound Direct Cleanup"]
    CleanReq --> Val1["Loopback + Flag + Zod\nFixed itemIds (<= 128, no wildcard)"]
    Val1 --> Queue["Worktree Cleanup Queue Lock\n(per-item execution + occupancy & active guards)"]
    Queue --> C1["task-checkout -> TaskManager.reclaim()\n(direct; drop retention only on ok:true)"]
    Queue --> C2["pool-slot -> Direct slot destroy/return"]
    Queue --> C3["leftover -> Contained removeTree()"]
    Queue --> C4["registered-leftover -> unlock + remove --force"]
    Queue --> C5["unknown-repository -> Contained removeTree()"]
    Queue --> C6["holding-entry -> WorktreeHolding.forcePurge()"]
    C1 & C2 & C3 & C4 & C5 & C6 --> Ref1["Re-project live issues +\nemit worktree_cleanup_changed"]
  end

  subgraph QaFlow["Read-Only Q&A Investigation"]
    QaReq --> Val2["Loopback + Flag + Zod\nSave selectedIds, set pendingQuestion,\nemit worktree_cleanup_changed (advances Inbox)"]
    Val2 --> Inspect["Read-Only Git/FS Inspector\nAll flagged rows; deep diffs/snippets for\nnamed or selectedIds rows"]
    Inspect --> Llm["worktree-cleanup-qa Daemon LLM Job\n(fast tier, spend recorded;\ndeterministic Git fallback on error)"]
    Llm --> Resurf["Clear pendingQuestion, append qaHistory,\nbump resurfaceRevision, emit SSE -> resurfaces card"]
  end
```

### Endpoint 1: `POST /api/worktrees/inbox-cleanup`

- **Security & Validation:**
  - Enforces `trustedLoopbackJsonRequest(c)` (403 on cross-site requests) and `disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)` (404 when flag is off).
  - Request body parsed via `parseBody(c, InboxWorktreeCleanupRequestSchema)` (`src/server/http-body.ts`):
    ```ts
    export const InboxWorktreeCleanupRequestSchema = z.object({
      /** Fixed snapshot-bound list of flagged issue IDs shown to the operator. */
      itemIds: z.array(z.string().min(1).max(256)).min(1).max(128),
    }).strict();
    ```
  - **Snapshot-bound invariant:** There is NO `all: true` wildcard parameter. Both **Clean up selected** and **Clean up all flagged** send the exact `itemIds[]` rendered on the card (excluding disabled active-task rows). An item flagged after render is never touched.

- **Response (`200 OK`):**
  ```ts
  export interface InboxWorktreeCleanupResult {
    cleaned: Array<{ id: string; label: string; freedBytes: number | null }>;
    failed: Array<{
      id: string;
      label: string;
      error: string;
      code: "occupied" | "active-task" | "not-found" | "git-error" | "fs-error";
    }>;
    state: WorktreeCleanupAttentionState;
  }
  ```

- **Per-Class Execution & Domain-Owned Edge-Class Removers** (all serialized by `src/server/worktrees/inbox-cleanup.ts` on `worktreeOperations.exclusive(...)` with `reserveWorktreeCleanup([path])`; each safety check stays inside its domain owner rather than being duplicated in `inbox-cleanup.ts`, while existing Settings > Worktrees UI/routes stay unchanged in this rollout and can later wire directly into the same domain methods):
  1. **`task-checkout` (`task:<taskId>`):** Re-reads task from SQLite, refuses with `active-task` if `!isInboxCleanableTaskStatus(task.status)` (shared `isTerminalTask` predicate), verifies zero live process occupancy across all primary and attached checkout paths (both live occupants and `unknown-occupancy` report `code: "occupied"`), and calls the existing manual `tasks.reclaim(taskId)` (`src/server/tasks.ts#L8660`, with durable SQLite lookup fallback). Manual `reclaim()` already runs `teardownWorktree` directly without checkout holding or `worktreeReturnBlocker`, while preserving `withCleanupReservation`, `quiesceLaunchedAgentBeforeCapture`, `settleArchivesBeforeTeardown`, and partial multi-repo release tracking (`releasedTaskResources(partial, reclaimedFrom(error))`). `deleteTaskWorktreeRetention(taskId)` is called **only when `reclaim()` returns `{ ok: true }`**; on partial failure the retention row and surviving checkout records stay intact for safe retry.
  2. **`pool-slot` (`slot:<slotId>`):** Re-reads slot & owning task, refuses with `active-task` if owned by a non-terminal task (`!isInboxCleanableTaskStatus(task.status)`) or occupied, executes direct slot reset/destroy via `WorktreeOperationsService`.
  3. **`leftover` (`leftover:<root>/<name>`):** Delegates to `WorktreeLeftovers.removeDirectLeftover(...)`, which reuses its existing canonical containment (`WORKTREES_DIR` / `CHECK_WORKTREES_DIR`), ownerlessness, and zero-occupancy checks before calling `removeTree(path)`.
  4. **`registered-leftover` (`registered:<root>/<name>`) - New (`WorktreeLeftovers.removeRegisteredLeftover`):** Reuses `WorktreeLeftovers` ownerlessness and zero-occupancy checks; unlocks if locked (`git -C <repoRoot> worktree unlock <path>`); runs `git -C <repoRoot> worktree remove --force <path>` (falling back to containment-verified `removeTree(path)` + `git worktree prune` only if admin metadata is broken).
  5. **`unknown-repository` (`unknown:<root>/<name>`) - New (`WorktreeLeftovers.removeUnknownRepositoryLeftover`):** Reuses `WorktreeLeftovers` strict canonical containment directly inside `WORKTREES_DIR` / `CHECK_WORKTREES_DIR`, ownerlessness, and zero-occupancy checks, then removes via symlink-safe `removeTree(path)`.
  6. **`holding-entry` (`holding:<id>`) - New (`WorktreeHolding.forcePurge(id)`):** Runs on `WorktreeHolding`'s serialized chain for stuck `moving`/`restoring`/`purging` entries; runs best-effort `git worktree remove --force` + `prune` when readable, unconditionally removes `<entry>/content` via `removeTree`, and drops the manifest directory.

### Endpoint 2: `POST /api/worktrees/inbox-cleanup/question`

- **Security & Validation:**
  - Enforces `trustedLoopbackJsonRequest(c)` and `disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)`.
  - Request body parsed via `parseBody(c, InboxWorktreeQuestionRequestSchema)`:
    ```ts
    export const InboxWorktreeQuestionRequestSchema = z.object({
      question: z.string().trim().min(1).max(2000),
      /** Snapshot-bound list of flagged issue IDs currently shown on the card. */
      itemIds: z.array(z.string().min(1).max(256)).min(1).max(128),
      /** Currently checked issue IDs, persisted so checkboxes restore cleanly when the card resurfaces. */
      selectedIds: z.array(z.string().min(1).max(256)).max(128).default([]),
    }).strict();
    ```
  - Refuses with `409 Conflict` if `pendingQuestion` is already in flight (single active inquiry at a time).

- **Immediate Response (`202 Accepted`):**
  - Sets `pendingQuestion`, saves `savedSelectedIds`, emits `worktree_cleanup_changed` over SSE (which immediately removes the card from `To answer` so `InboxSplitView` advances to the next item), and returns `{ ok: true, questionId, state }`.

- **Background Read-Only Investigation (`src/server/worktrees/inbox-cleanup-qa.ts`):**
  1. **Target Prioritization:** Builds bounded summary context for all flagged worktrees in `itemIds[]`, and selects up to 4 priority worktrees for deep inspection: any worktree whose task title, repo name, branch, or folder name is mentioned in `question`, followed by worktrees in `selectedIds[]` (or all flagged worktrees if <= 4 total).
  2. **Strictly Read-Only Git/FS Inspection (Shared Helper + Secret Exclusions):**
     - Reuses the single hardened read-only Git helper in `src/server/worktrees/cleanup-preview-facts.ts` (`isolatedGitEnvironment()`, `--no-optional-locks`, `-c core.fsmonitor=false`, canonical root containment checks) and the exact same unpushed-commit rule as `worktreeReturnBlocker` (`HEAD --not --remotes=origin`, `src/server/git/worktree-return-safety.ts#L157`), with Q&A bounds (15s per command timeout).
     - Collects for priority worktrees: `git status --porcelain=v1 -uall` (up to 40 entries), `git diff --stat` + bounded diff snippets (up to 4 KiB per worktree), short UTF-8 head previews of small untracked regular text files (up to 2 KiB, skipping binaries and symlinks), `git log --oneline --stat HEAD --not --remotes=origin` (up to 10 commits), and for non-Git / unknown-repo / holding entries a bounded top-level directory listing (file names and sizes only, never following symlinks).
     - **Secret-bearing file exclusion:** Any file whose name or path matches environment files (`.env`, `.env.*`, `*.env`), private keys/keystores (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `*.ppk`), certificates (`*.crt`, `*.cer`, `*.der`), or credential stores (`.npmrc`, `.pypirc`, `.netrc`, `credentials.json`, `service-account*.json`, `.aws/credentials`, `.kube/config`, `*secret*`, `*token*`, `*credential*`) is **listed by relative path (and byte size) only, never content-previewed and never included in diff snippets**.
     - Total prompt evidence payload capped at 24 KiB to keep latency and token usage low.
  3. **Daemon LLM Job (`worktree-cleanup-qa`):**
     - Appends `"worktree-cleanup-qa"` to `LLM_JOB_IDS` in `src/shared/llm-jobs.ts` (append-only invariant preserved!) with `LLM_JOB_SPECS["worktree-cleanup-qa"]`:
       - `envKey`: `"WORKTREE_CLEANUP_QA_MODEL"`, `envVar`: `"MISSION_WORKTREE_CLEANUP_QA_MODEL"`
       - `fallback`: `"claude-haiku-4-5"`
       - `label`: `"Worktree cleanup Q&A"`
       - `blurb`: `"Inspects flagged worktrees read-only to answer your questions from the Attention Inbox."`
       - `previewFlag`: `AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID`
     - Calls `runJob("worktree-cleanup-qa", prompt, { timeoutMs: 45_000 })` (tool-less, strictly read-only over the pre-collected Git/FS evidence) and records spend via `recordSpendReport`.
     - **Guaranteed Resurface Fallback & Concurrent-Cleanup Idempotency:** Wrapped in `try / finally` with a 45s timeout. If the LLM runner is unavailable, errors, or times out, formats the deterministic read-only Git/FS findings directly as Markdown with `fallbackReason` populated so the card ALWAYS resurfaces when issues remain. Before completing, `completeQuestion(exchange)` checks the live state: if `issues.length === 0`, `pendingQuestion === null`, or `pendingQuestion.id !== exchange.id` (for example, all flagged items were cleaned up via the cleanup API or Settings > Worktrees while the question was in flight), `completeQuestion` is a strict no-op (drops the stale exchange and never resurfaces an empty card). If some items were removed mid-flight while others remain, `completeQuestion` intersects `exchange.inspectedIds` and `savedSelectedIds` against the surviving live (and cleanable) issue IDs before resurfacing.
     - Also on daemon startup, any stale `pendingQuestion` persisted before a crash is cleared on load so the card never stays hidden across restarts.

### Non-Negotiable Safety Invariants

- **Never touch active or non-terminal tasks:** Client and server share one browser-safe predicate (`isInboxCleanableTaskStatus(status)` = `isTerminalTask(status)`). Any worktree whose owning task is non-terminal (`running`, `dispatching`, `hibernated`, `backlog`) has `cleanable: false`, renders with a disabled checkbox, is excluded from "Clean up all", and is rejected server-side (`active-task`).
- **Never delete under live processes:** Process occupancy (`inspectWorktreeOccupancy`) is re-checked synchronously inside the cleanup lock immediately before every removal. Occupied or unknown-occupancy directories fail cleanly while remaining items continue.
- **Strict path containment & symlink safety:** Every filesystem read and removal validates canonical root containment and never follows symlinks (`removeTree` for deletes; `lstat` checks before reading untracked file previews).
- **Snapshot-bound batching:** The server only attempts the exact `itemIds[]` supplied by the client; newly flagged worktrees are never swept into an in-flight "Clean up all".
- **Q&A is strictly read-only and secret-safe:** The Q&A inspector never writes to a worktree, never runs repository hooks/scripts, never unlocks or modifies Git refs, never reads or diffs secret-bearing file contents (environment files, keys, certificates, credential stores are listed by filename only), and always resurfaces the card even on LLM failure or daemon restart.

---

## Finalized UI Design & Interactive Mock-up

The finalized interactive Variant B mock-up (git-ignored session artifact) lives at `docs/mockups/inbox-worktree-cleanup/compact-triage-table.html` and is linked directly in the retained `plan.html` viewer:

- **Variant B (Finalized): Compact Triage Table + Respond with Question** (`docs/mockups/inbox-worktree-cleanup/compact-triage-table.html`)

### Key UI Behaviors

1. **Returned Q&A Banner:** When the card resurfaces after an inquiry, an inline blue-tinted Q&A banner sits directly above the table toolbar showing the operator's question, the inspector's concise Markdown answer (listing exact files, commit SHAs/messages, and safety observations), and how many worktrees were inspected read-only. Prior exchanges in the current stretch collapse under a compact disclosure so the table remains scannable.
2. **Compact 5-Column Triage Table:**
   - Columns: `Sel` (checkbox) | `Task / Worktree` (name, repo, branch, slot/type) | `Task Status` (`Completed` + `PR Merged/Open`, `Failed`, `Cancelled`, `Unowned · Registered`, `Unknown repo`, `Holding error`, `Active · Running`) | `Why Automatic Cleanup Skipped` (concise reason + red inline risk callout for incomplete tasks / unknown repos + expandable `<details>` showing bounded modified/untracked file paths, unpushed commits, and full path) | `Size`.
   - Quick-select bar: `Completed (N)` · `All removable (N)` · `None`.
   - Default checkbox selection: Completed (`done`) tasks pre-checked; all other removable items unchecked; active tasks locked/disabled with an `Open session` button. When returning from a Q&A inquiry, the operator's `savedSelectedIds` are restored (intersected with still-present cleanable issues).
3. **Freeform Question Composer & Three Footer Actions:**
   - Textarea labeled `Ask a question about these worktrees (optional)` with hint `Card advances while investigating and returns here with the answer`.
   - Inline red warning strip immediately above the buttons: *"Immediate permanent removal: Clicking Clean up discards uncommitted changes and unpushed commits without a second confirmation. 'Clean up all flagged' removes only the N removable items shown above (skips active tasks)."*
   - Three buttons side by side (plus `Settings > Worktrees` link on the right):
     - **Clean up selected** (solid danger button; disabled when 0 checked)
     - **Clean up all flagged (N)** (danger-outline button; sends all N cleanable `itemIds[]` shown)
     - **Respond with question** (muted/disabled while textarea is empty; **illuminates with primary accent fill + subtle glow and becomes the card's `Cmd+Enter` action** as soon as non-whitespace text is entered).
4. **Live Progress, Partial Failure & Auto-Withdrawal:**
   - While cleanup runs, buttons show in-flight progress (`Cleaning up N worktrees...`); succeeded rows disappear immediately on SSE refresh; any item blocked by a live process stays visible with an inline error alert.
   - When the final flagged worktree is cleaned up (from Inbox, Settings > Worktrees, or git), the Inbox item auto-withdraws and `InboxSplitView` advances cleanly.

---

## Phased Implementation Plan

See [phased-plan.md](phased-plan.md) for the agent-authored 4-phase merge-aware decomposition (consolidating the approved Revision 2 6-step outline into 4 phases covering the exact same scope) and dependency graph:

1. **Phase 1 - Foundation Contracts, Structured Sweep Projection & Live SSE State** ([phase-1-sweep-projection-and-contracts.md](phase-1-sweep-projection-and-contracts.md))
2. **Phase 2 - Snapshot-Bound Direct Cleanup API & Edge-Class Removers** ([phase-2-direct-cleanup-api.md](phase-2-direct-cleanup-api.md))
3. **Phase 3 - Read-Only Worktree Q&A Inspector & Question Endpoint** ([phase-3-readonly-qa-inspector.md](phase-3-readonly-qa-inspector.md))
4. **Phase 4 - Live Attention Inbox Card (Variant B), Fold Parity, E2E & Documentation** ([phase-4-inbox-card-and-e2e.md](phase-4-inbox-card-and-e2e.md))

---

## Verification Strategy

- **Unit & HTTP tests (`node --test --import ./test/setup-state.mjs --import tsx ...`):**
  - `test/worktree-automatic-cleanup.test.ts`: structured issue projection for all 6 classes, PR/status enrichment, bounded file/commit previews, `defaultSelected` / `cleanable` flags, live re-validation.
  - `test/worktree-inbox-cleanup.test.ts`: `POST /api/worktrees/inbox-cleanup` validation, loopback guard, snapshot-bound isolation, all 6 class removers, occupancy (`occupied` + `unknown-occupancy`) & non-terminal task refusals, scout archive settlement refusal, multi-repo mid-reclaim partial failure (retention row preserved until full success), and batch partial failures.
  - `test/worktree-inbox-cleanup-qa.test.ts`: `POST /api/worktrees/inbox-cleanup/question`, read-only Git/FS inspection bounds, symlink & secret-bearing file exclusions, fake LLM runner answer + deterministic fallback, `pendingQuestion` hide/resurface & `savedSelectedIds` restoration, concurrent-cleanup/resolved-meanwhile idempotency, and startup crash recovery.
  - `test/attention-fold.test.ts` & `test/inbox-figures.test.ts`: `worktree_cleanup` ordering, `asks` parity, `pendingQuestion` hiding, `resurfaceRevision` resurfacing, `worktreeCleanup` category toggle, auto-withdrawal.
  - `test/worktree-cleanup-inbox-card.test.tsx`: `renderToStaticMarkup` checks for table markup, expandable details, Q&A banner, illuminated Respond with question button, active-task lock state, and red warning text.
- **Playwright E2E (`npm run build && npx playwright test e2e/specs/inbox-worktree-cleanup.spec.ts`):**
  - Full browser verification against built daemon + dashboard with fake fixtures, zero model tokens, and role/label/placeholder selectors only (no `data-testid`).
- **Static & Build Gates:** `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and `node scripts/check-doc-links.mjs`.
