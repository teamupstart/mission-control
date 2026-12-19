# Phase 3: Read-Only Worktree Q&A Inspector & Question Endpoint

## 1. Outcome and Value

Deliver the asynchronous, strictly read-only **"Respond with question"** investigation pipeline (`POST /api/worktrees/inbox-cleanup/question`), a prioritized read-only Git/FS evidence collector, and a dedicated daemon LLM job (`worktree-cleanup-qa`) with guaranteed deterministic fallback. When the operator submits a question about blocking files, unpushed commits, or cleanup safety, the endpoint immediately saves their checkbox selections and hides/advances the card out of **To answer**, inspects all flagged worktrees read-only (giving deeper file/diff snippets to referenced or checked rows), and resurfaces the card with the requested answer attached inline.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisite:** Phase 1 ([phase-1-sweep-projection-and-contracts.md](phase-1-sweep-projection-and-contracts.md)).
- **Concurrency:** Independent of Phase 2; Phases 2 and 3 may execute and merge concurrently in either order.
- **Repository:** `mission-control` only.

## 3. Scope and Explicit Non-Goals

### In Scope
- Append `"worktree-cleanup-qa"` to `LLM_JOB_IDS` and `LLM_JOB_SPECS` in `src/shared/llm-jobs.ts` (append-only invariant!), configurable in Settings > Models (`MISSION_WORKTREE_CLEANUP_QA_MODEL`, fast fallback `claude-haiku-4-5`, gated by `previewFlag: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID`).
- New module `src/server/worktrees/inbox-cleanup-qa.ts`:
  - **Prioritized read-only Git/FS inspection:** Summarizes all flagged worktrees in `itemIds[]` and selects up to 4 priority worktrees for deeper inspection (matching any task title, repo name, branch, or folder name mentioned in `question` first, followed by `selectedIds[]`, or all flagged items if <= 4 total).
  - Strictly read-only inspection reusing Phase 1's shared `src/server/worktrees/cleanup-preview-facts.ts` helper (`runReadOnlyWorktreeGit`, `inspectWorktreeStatus`, `inspectUnpushedCommits` using `isolatedGitEnvironment()`, `--no-optional-locks`, `-c core.fsmonitor=false`, canonical root containment checks, never following symlinks, skipping binary files, 15s per command timeout):
    - Status via `inspectWorktreeStatus(path, { limit: 40, timeoutMs: 15_000 })` (`git status --porcelain=v1 -uall`)
    - `git diff --stat` + bounded diff snippets via `runReadOnlyWorktreeGit` (up to 4 KiB per priority worktree, excluding secret-bearing files)
    - Short UTF-8 head previews of small untracked regular text files (up to 2 KiB, checking `lstat` is regular file, never symlink, excluding secret-bearing files)
    - Unpushed commits via `inspectUnpushedCommits(path, { limit: 10, includeStat: true, timeoutMs: 15_000 })` using the single shared `HEAD --not --remotes=origin` definition matching `worktreeReturnBlocker` (`src/server/git/worktree-return-safety.ts#L157`)
    - Bounded top-level directory listing (names + sizes) for non-Git `leftover`, `unknown-repository`, or `holding-entry` items
    - **Secret-bearing file exclusion (hard rule):** Files whose name or path matches environment files (`.env`, `.env.*`, `*.env`), private keys/keystores (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `*.ppk`), certificates (`*.crt`, `*.cer`, `*.der`), or credential stores (`.npmrc`, `.pypirc`, `.netrc`, `credentials.json`, `service-account*.json`, `.aws/credentials`, `.kube/config`, `*secret*`, `*token*`, `*credential*`) MUST be **listed by relative path (and byte size) only, never content-previewed and never included in diff snippets**.
    - Total evidence payload capped at 24 KiB.
  - **LLM invocation & spend accounting:** Calls `runJob("worktree-cleanup-qa", prompt, { timeoutMs: 45_000 })` (with injectable `runJob` seam for tests so tests never spend model tokens!).
  - **Guaranteed deterministic fallback:** On LLM error, unavailability, or timeout, formats the collected read-only Git/FS evidence directly into concise Markdown with `fallbackReason` populated so the card ALWAYS resurfaces.
- HTTP route `POST /api/worktrees/inbox-cleanup/question` in `src/server/routes.ts`:
  - Enforces `trustedLoopbackJsonRequest`, `disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)`, and `parseBody(c, InboxWorktreeQuestionRequestSchema)`.
  - Returns `409 Conflict` if `worktreeSweep.attentionState().pendingQuestion !== null`.
  - Synchronously calls `worktreeSweep.beginQuestion(...)` (saving `savedSelectedIds` and setting `pendingQuestion`), emits `registry.emitWorktreeCleanupChanged(state)` so the card advances immediately, kicks off background investigation, and returns `202 Accepted` `{ ok: true, questionId, state }`.
  - When investigation settles (in `try / finally`), calls `worktreeSweep.completeQuestion(exchange)` (which re-validates live issues first: if `issues.length === 0`, `pendingQuestion === null`, or `pendingQuestion.id !== exchange.id` because worktrees were cleaned up via `POST /api/worktrees/inbox-cleanup` or Settings > Worktrees while pending, it is an idempotent no-op that drops the stale exchange and never resurfaces an empty card; otherwise it intersects `exchange.inspectedIds` and `savedSelectedIds` against surviving live/cleanable issues, clears `pendingQuestion`, appends to `qaHistory`, and increments `resurfaceRevision`) and emits `registry.emitWorktreeCleanupChanged(nextState)` when state changed.
- Focused unit & HTTP tests in `test/worktree-inbox-cleanup-qa.test.ts` (strictly using fake LLM seam, zero real tokens).

### Explicit Non-Goals
- Do NOT implement `POST /api/worktrees/inbox-cleanup` or destructive removers (owned by Phase 2).
- Do NOT modify `foldAttention`, `INBOX_CATEGORIES`, or build the React card UI (owned by Phase 4).
- Never mutate any worktree, write any file inside a worktree, run repo hooks, or spawn an interactive agent session.

## 4. Repository Findings & Inherited Contracts

- Inherits `InboxWorktreeQuestionRequestSchema`, `InboxWorktreeQuestionAccepted`, `WorktreeCleanupQaExchange`, `WorktreeSweep.beginQuestion` / `completeQuestion` / `clearPendingQuestion`, `Registry.emitWorktreeCleanupChanged`, and the shared read-only Git helper `src/server/worktrees/cleanup-preview-facts.ts` (`runReadOnlyWorktreeGit`, `inspectWorktreeStatus`, `inspectUnpushedCommits` with `HEAD --not --remotes=origin`) from Phase 1.
- `LLM_JOB_IDS` in `src/shared/llm-jobs.ts` is strictly append-only (never rename or reorder existing IDs); `src/server/llm/status.ts`, `src/server/session-settings-owners.ts`, and `src/shared/protocol.ts` derive their config schemas automatically from `LLM_JOB_IDS`.
- `runJob` in `src/server/llm/jobs.ts` resolves the configured provider, model, effort, and thinking level from `getLlmConfig()` at call time and rejects on spawn/timeout/exit failure, which matches our deterministic fallback pattern.

## 5. Implementation Steps (Execution Order)

1. **Register LLM job (`src/shared/llm-jobs.ts`):**
   - Append `"worktree-cleanup-qa"` at the end of `LLM_JOB_IDS`.
   - Add `LLM_JOB_SPECS["worktree-cleanup-qa"]` (`envKey: "WORKTREE_CLEANUP_QA_MODEL"`, `envVar: "MISSION_WORKTREE_CLEANUP_QA_MODEL"`, `fallback: "claude-haiku-4-5"`, `label: "Worktree cleanup Q&A"`, `blurb: "Inspects flagged worktrees read-only to answer your questions from the Attention Inbox."`, `previewFlag: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID`).
2. **Read-only Git/FS inspector & prompt builder (`src/server/worktrees/inbox-cleanup-qa.ts`):**
   - Implement target prioritization: score flagged `WorktreeCleanupIssue` entries by case-insensitive match against `question` (task title, repo name, branch, folder basename) first, then membership in `selectedIds`, picking up to 4 priority targets for deep inspection while including concise metadata for every flagged item.
   - Implement read-only inspection per target kind by calling Phase 1's shared `cleanup-preview-facts.ts` helpers (`inspectWorktreeStatus`, `inspectUnpushedCommits`, `runReadOnlyWorktreeGit`) rather than duplicating Git hardening or unpushed-commit logic, adding Q&A-specific regular-file previews and diff snippets for Git worktrees and bounded `opendir`/`lstat` listings for non-Git `leftover` / `unknown-repository` / `holding-entry` items.
   - Enforce a dedicated secret-file matcher (`isSecretBearingWorktreePath(relPath)`) before reading any untracked file preview or packing any `git diff` hunk (filtering diff paths and omitting excluded files' hunks) so environment files, private keys, certificates, and credential stores are listed by filename/size only and never sent to the model or persisted in `qaHistory`.
   - Enforce strict byte budgets (4 KiB diff per worktree, 2 KiB per untracked file snippet, 24 KiB total evidence cap) and strip/redact binary content (`NUL` byte check).
   - Build a tight, deterministic Markdown prompt instructing the model to answer the operator's question concisely using ONLY the inspected evidence, naming exact files and commit SHAs, and stating clearly when something could not be inspected.
   - Format a clean deterministic Markdown fallback function (`formatDeterministicQaFallback`) from the same collected evidence in case `runJob` throws or times out.
3. **Async Q&A orchestrator & route (`src/server/worktrees/inbox-cleanup-qa.ts`, `src/server/routes.ts`, `src/server/index.ts`):**
   - Wire `WorktreeCleanupQaService` with injectable `runJob` and `now` seams.
   - Add `app.post("/api/worktrees/inbox-cleanup/question", ...)` in `src/server/routes.ts`:
     - Validate loopback, feature flag, and `InboxWorktreeQuestionRequestSchema` via `parseBody`.
     - Return `409` if `pendingQuestion` is active or `400` if none of `itemIds` match currently flagged issues.
     - Call `worktreeSweep.beginQuestion(...)` + `registry.emitWorktreeCleanupChanged(state)` synchronously before returning `202 Accepted`.
     - Run background inspection + `runJob` inside `try / catch / finally`, always calling `worktreeSweep.completeQuestion(exchange)` (with `exchange.id === questionId`). `completeQuestion` enforces the concurrency/idempotency rule: if all issues were resolved meanwhile (`issues.length === 0`) or `pendingQuestion?.id !== questionId`, it drops the stale exchange as a no-op without resurfacing; if a subset of issues was cleaned up while the question ran, it intersects `exchange.inspectedIds` and `savedSelectedIds` with surviving live/cleanable issues before appending `qaHistory`, clearing `pendingQuestion`, and bumping `resurfaceRevision`, then emits `registry.emitWorktreeCleanupChanged(nextState)`.

## 6. Data, API, and Compatibility Details

- `POST /api/worktrees/inbox-cleanup/question` returns `202 Accepted` immediately so the browser never blocks waiting on Git/LLM I/O and the Inbox card advances at once.
- `qaHistory` stays bounded to the latest 5 exchanges and is cleared automatically once `issues.length === 0`.
- `LLM_JOB_IDS` remains append-only; existing stored `llm` config blobs continue parsing cleanly.

## 7. Tests and Verification Commands

- Add `test/worktree-inbox-cleanup-qa.test.ts` (using `tempDir` + real temp git repos + fake `runJob` seam - zero model tokens):
  - Rejects cross-site (403), disabled flag (404), blank question (400), and concurrent second question while `pendingQuestion` is active (409).
  - Verifies `202 Accepted` sets `pendingQuestion`, persists `savedSelectedIds`, and emits `worktree_cleanup_changed` before background completion.
  - Verifies prioritization inspects worktrees named in the question even when unchecked, and inspects `selectedIds` next.
  - Verifies read-only safety and secret exclusions: symlinks outside checkout and binary files are skipped; worktree files and git index are completely unchanged after inspection; a dirty worktree containing untracked and tracked secret-bearing files (for example `.env.local`, `id_rsa`, `credentials.json`) queried with `"what is this untracked file?"` passes their filenames into the fake `runJob` prompt while strictly omitting all file contents and diff hunks.
  - Verifies LLM answer attaches to `qaHistory`, clears `pendingQuestion`, bumps `resurfaceRevision`, and broadcasts `worktree_cleanup_changed`.
  - Verifies deterministic fallback resurfaces the card with `fallbackReason` when `runJob` throws or times out.
  - Verifies concurrent-cleanup / resolved-meanwhile idempotency: (a) when all flagged issues are removed via cleanup or `revalidateAttention` while `runJob` is in flight, `pendingQuestion` clears immediately and the late `completeQuestion` call is a no-op (`issues: []`, `qaHistory: []`, card does not resurface); (b) when 1 of 2 flagged issues is removed while `runJob` is in flight, `completeQuestion` resurfaces with only the surviving issue and intersects `savedSelectedIds` and `exchange.inspectedIds` to live/cleanable IDs.
  - Verifies `LLM_JOB_IDS` append-only contract and Settings > Models job resolution.
- Verification commands:
  ```sh
  node --test --import ./test/setup-state.mjs --import tsx test/worktree-inbox-cleanup-qa.test.ts test/llm-jobs.test.ts
  npm run typecheck
  npm run lint
  npm run konsistent
  ```

## 8. Merge and Exit Criteria

- `POST /api/worktrees/inbox-cleanup/question` advances and resurfaces state reliably on both LLM success and LLM failure.
- Strictly zero filesystem/Git mutations occur during inspection.
- Focused tests, `typecheck`, `lint`, and `konsistent` pass cleanly.

## 9. Downstream Handoff

- **Phase 4** submits `{ question, itemIds, selectedIds }` to `POST /api/worktrees/inbox-cleanup/question` when the operator clicks **Respond with question** (or presses `Cmd+Enter` in the question box), lets `InboxSplitView` advance automatically when `pendingQuestion !== null` removes the item from `foldAttention`, and renders `state.qaHistory` + restores `state.savedSelectedIds` when the card resurfaces.

## 10. Cross-Phase Audit Record

- **Audit check 1 (LLM invocation):** Reconciled `plan.md` to call `runJob("worktree-cleanup-qa", ...)` from `src/server/llm/jobs.ts` rather than `llmRunner` directly so Settings > Models overrides work dynamically.
- **Audit check 2 (Parallelism with Phase 2):** Confirmed disjoint files (`inbox-cleanup-qa.ts` and `llm-jobs.ts`) and independent route handler in `src/server/routes.ts`; safe to run and merge concurrently with Phase 2.
