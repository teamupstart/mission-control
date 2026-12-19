# Actionable Automatic Worktree Cleanup in the Attention Inbox - Phased Implementation Index

- **Source plan:** [plan.md](plan.md) (operator approved managed plan `dad59d69-a123-46a7-9aa2-9b1ae82f1af4` Revision 2 in review `d0f0e8d8-3025-4a20-9ff7-9cb7ba6cac9d`; this 4-phase decomposition is an agent-authored restructuring of Revision 2's 6-step outline, with subsequent doc-link, Inspector, and feasibility hardening applied without altering any settled product decision)
- **Target repository:** `mission-control` (single-repository implementation; every phase lands in this repository)
- **Submitted follow-up selection:** `Create phased implementation plan` (with `Approve final bundle` on Revision 2)

---

## Incorporated Human Decisions

All requirements below are settled and binding across every phase:

1. **Inbox surface & counting:** Dedicated live `worktree_cleanup` item in **To answer** (counts `1` in `asks`), replacing static `reports.postNotice` Markdown notices.
2. **UI layout:** Finalized **Variant B: Compact Triage Table** (`docs/mockups/inbox-worktree-cleanup/compact-triage-table.html`) - aligned 5-column table (`Sel`, `Task / Worktree`, `Task Status`, `Why Automatic Cleanup Skipped`, `Size`), quick-select links, and expandable bounded file/commit previews (zero LLM tokens).
3. **Disposal & confirmation:** Direct removal/reset (no holding area detour) with **no second confirmation click** and clear inline red permanent-deletion warning text.
4. **Checkbox defaults & non-terminal tasks:** Pre-check only Completed (`done`) tasks by default; leave incomplete terminal (`failed`/`cancelled`) and unowned/edge items unchecked; show non-terminal (`running`/`dispatching`/`hibernated`/`backlog`) task worktrees with their status badge, disabled checkbox, excluded from "Clean up all" via one shared `isInboxCleanableTaskStatus` (`isTerminalTask`) predicate, and `Open session` / Settings link.
5. **Snapshot-bound "Clean up all" & full edge-class support:** Send fixed `itemIds[]` rendered on the card (no wildcard) across all 6 classes: `task-checkout`, `pool-slot`, `leftover`, `registered-leftover` (unlock + force remove), `unknown-repository` (containment-verified `removeTree`), and `holding-entry` (`forcePurge`). Safety checks live in their domain owners (`WorktreeLeftovers`, `WorktreeOperationsService`, `WorktreeHolding`, `TaskManager`); Settings > Worktrees UI/routes remain unchanged in Phase 2.
6. **"Respond with question" 3rd action:** Freeform question textarea + `Respond with question` button that illuminates and binds `Cmd+Enter` when text is entered; submitting saves checkbox selections and temporarily clears/advances the card from **To answer**, inspects all flagged rows read-only via the shared Phase 1 helper (reusing `HEAD --not --remotes=origin` and excluding secret-bearing files from previews/diffs, listing them by filename only), runs a dedicated fast daemon LLM job (`worktree-cleanup-qa` with deterministic Git fallback), and resurfaces the card in **To answer** with the answer inline.
7. **Settings & flag (explicit preview-flag exception):** Add dedicated `worktreeCleanup` category toggle in Settings > Inbox (on by default); ship directly under existing default-on `automatic-worktree-cleanup` flag per operator Interview Round 1 exception (rollback via Settings > Inbox toggle, disabling `automatic-worktree-cleanup`, or reverting Phase 4).

---

## Investigated Repository Findings & Discrepancies Reconciled

Verifying `plan.md` against the current codebase surfaced five exact implementation corrections that govern all phase files:

1. **`ServerEvent` location:** `ServerEvent` is declared in `src/shared/types.ts` (around line 4240), not `src/shared/protocol.ts`. Phase 1 adds `worktree_cleanup_changed` to `src/shared/types.ts` and updates `src/web/useEventStream.ts` in the same phase so its exhaustive `ServerEvent` switch always compiles.
2. **Daemon LLM job entry point:** Background jobs call `runJob(jobId, prompt, { timeoutMs })` from `src/server/llm/jobs.ts` (not `llmRunner` directly), so Settings > Models provider/model/effort overrides apply live without restarting the daemon.
3. **Inbox badge count invalidation:** `invalidatesReportCounts(event)` in `src/server/registry.ts` (line 1233) controls desktop tray/dock `asks` refresh and must handle `case "worktree_cleanup_changed": return featureEnabled(INBOX_TITLE_BAR_FLAG_ID);`.
4. **No dead settings controls in intermediate phases:** Adding `"worktreeCleanup"` to `INBOX_CATEGORIES` requires updating `INBOX_CATEGORY_COPY` (`src/shared/settings-controls.ts`) and `CATEGORY_GAP_PHRASE` (`src/web/lib/inbox-title-bar.ts`). Keeping `"worktreeCleanup"` in **Phase 4** (alongside the live Inbox fold and UI) avoids exposing an inert toggle in Phases 1-3. Similarly, `"worktree-cleanup-qa"` enters `LLM_JOB_IDS` / `LLM_JOB_SPECS` in **Phase 3** where it is actually wired.
5. **Atomic retirement of static `postNotice`:** Static `reports.postNotice` for worktree cleanup stays active through Phases 1-3 and is retired atomically in **Phase 4** (alongside auto-marking legacy unread `"Worktree cleanup needs you"` notices read via `ReportManager.markRead(id, "mark-read")`) so no merged commit leaves operators blind to cleanup skips.

---

## Sizing Estimate & Phase-Count Rationale

- **Estimated non-test production code:** **1,670 to 2,270 lines** across shared contracts, sweep/holding projection, 6-class direct filesystem/Git removers, read-only Q&A inspector + LLM job, SSE/Registry, Inbox fold + desktop figures, React Compact Triage Table card, CSS, and documentation.
- **Why 4 phases (consolidated from `plan.md`'s 6-step outline):**
  - The total effort far exceeds the 200-line one-shot threshold and spans distinct high-risk subsystems (destructive Git/FS cleanup, read-only LLM Q&A, and reactive Inbox UI/fold).
  - Horizontal layer splits (such as separate "Inbox fold" vs "UI" vs "E2E & docs" phases) would create dead intermediate states or test/docs-only catch-all PRs. Combining the Inbox fold, category toggle, Compact Triage Table UI, static-notice retirement, Playwright E2E, and docs into **Phase 4** delivers one atomic, verifiable vertical slice.
  - Separating **Phase 2 (Direct Cleanup API)** and **Phase 3 (Read-Only Q&A Inspector)** after **Phase 1 (Contracts & Sweep Projection)** isolates destructive Git/FS mutations from read-only LLM inquiry, makes each PR independently reviewable and testable, and unlocks **true parallel execution** between Phases 2 and 3.

---

## Phase Table & Dependency Graph

| Phase | File | Direct Prerequisites | Concurrency Group | Est. Non-Test LOC | UI / Model Note |
| --- | --- | --- | --- | --- | --- |
| **Phase 1** | [phase-1-sweep-projection-and-contracts.md](phase-1-sweep-projection-and-contracts.md) | Planning PR merge | Group A | 420-560 | Backend/shared + `useEventStream` wire hook |
| **Phase 2** | [phase-2-direct-cleanup-api.md](phase-2-direct-cleanup-api.md) | Phase 1 | Group B (parallel with Phase 3) | 380-520 | Backend/FS/Git only |
| **Phase 3** | [phase-3-readonly-qa-inspector.md](phase-3-readonly-qa-inspector.md) | Phase 1 | Group B (parallel with Phase 2) | 320-440 | Backend read-only Q&A + LLM job |
| **Phase 4** | [phase-4-inbox-card-and-e2e.md](phase-4-inbox-card-and-e2e.md) | Phase 2, Phase 3 | Group C | 550-750 | UI components - schedule with `claude-opus-5-5` |

```mermaid
flowchart TD
  Plan["Planning PR Merge\n(docs/plans/inbox-worktree-cleanup/*)"] --> P1["Phase 1: Contracts, Sweep Projection & Live SSE"]
  P1 --> P2["Phase 2: Snapshot-Bound Direct Cleanup API & 6-Class Removers"]
  P1 --> P3["Phase 3: Read-Only Q&A Inspector & Question Endpoint"]
  P2 --> P4["Phase 4: Live Inbox Card (Variant B), Fold, Category, E2E & Docs"]
  P3 --> P4
```

### Merge Order & Concurrency

1. **Planning PR** merges first to publish all Markdown artifacts to `main`.
2. **Phase 1** executes and merges first (establishes all shared types, persisted `SweepState.attention`, `WorktreeSweep` attention/question state methods, `WorktreeHolding.listStuck()`, and SSE snapshot/event wiring).
3. **Phase 2** and **Phase 3** run **concurrently** and may merge in either order (disjoint new modules `inbox-cleanup.ts` vs `inbox-cleanup-qa.ts`, distinct endpoints in `src/server/routes.ts`, and independent test files).
4. **Phase 4** executes after both Phase 2 and Phase 3 merge, flipping on the live Inbox surface, retiring legacy static reports, and shipping Playwright E2E and updated docs.

---

## Cross-Phase Contracts (Pinned)

- **Deterministic issue IDs (owned by Phase 1, consumed by Phases 2, 3, 4):**
  - `task:<taskId>`, `slot:<slotId>`, `leftover:<root>/<name>`, `registered:<root>/<name>`, `unknown:<root>/<name>`, `holding:<holdingId>`.
- **Shared cleanability predicate & read-only Git helper (owned by Phase 1, consumed by Phases 2, 3, 4):**
  - `isInboxCleanableTaskStatus(status)` in `src/shared/worktree-automatic-cleanup.ts` (delegating to `isTerminalTask(status)`).
  - `src/server/worktrees/cleanup-preview-facts.ts` (single hardened read-only Git runner + `HEAD --not --remotes=origin` unpushed-commit helper reused by both Phase 1 sweep previews and Phase 3 Q&A).
- **`WorktreeSweep` state mutation API (single source of truth; owned by Phase 1, called by Phases 2 & 3):**
  - `attentionState()`, `revalidateAttention()`, `beginQuestion({ id, question, selectedIds, now })`, `completeQuestion(exchange)`, `clearPendingQuestion()`, `clearStalePendingOnBoot()`.
- **HTTP Endpoints:**
  - `POST /api/worktrees/inbox-cleanup` (owned by Phase 2, consumed by Phase 4) - accepts `{ itemIds: string[] }` (1..128), returns `{ cleaned, failed, state }`.
  - `POST /api/worktrees/inbox-cleanup/question` (owned by Phase 3, consumed by Phase 4) - accepts `{ question, itemIds, selectedIds }`, returns `202 Accepted` `{ ok: true, questionId, state }`.
- **SSE Event & Snapshot (owned by Phase 1, consumed by Phase 4):**
  - `Registry.snapshot().worktreeCleanupAttention` (reads directly from `WorktreeSweep` via a registered reader, never a shadow copy) and `ServerEvent` `{ type: "worktree_cleanup_changed", state }` emitted via `Registry.emitWorktreeCleanupChanged(state)`, exposed on `useEventStream().worktreeCleanupAttention`.

---

## Final Verification Strategy

Each phase runs focused unit/route/render tests covering its own behavior plus `npm run typecheck`, `npm run lint`, and `npm run konsistent`. Phase 4 additionally runs `npm run build`, `npm run smoke`, `npx playwright test e2e/specs/inbox-worktree-cleanup.spec.ts` (with fake git/worktree and fake LLM fixtures, zero model tokens, zero `data-testid`), and `node scripts/check-doc-links.mjs`.
