# Phase 4: Live Attention Inbox Card (Variant B), Fold Parity, E2E & Documentation

## 1. Outcome and Value

Complete the user-facing experience end to end: wire live `worktree_cleanup` items into the Attention Inbox fold and desktop tray counts, add the `worktreeCleanup` category toggle in Settings > Inbox, build the finalized **Variant B Compact Triage Table** Inbox card with expandable file/commit details, returned Q&A banner, freeform question box, illuminated **Respond with question** button, inline red warning, and single-click **Clean up selected** / **Clean up all flagged** controls, retire legacy static `reports.postNotice` notices atomically, and verify the entire flow with unit, static render, and Playwright E2E tests plus updated documentation.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Phase 2 ([phase-2-direct-cleanup-api.md](phase-2-direct-cleanup-api.md)) and Phase 3 ([phase-3-readonly-qa-inspector.md](phase-3-readonly-qa-inspector.md)).
- **Repository:** `mission-control` only.
- **Model requirement (repository standing instruction):** Contains UI components - schedule with `agent: "claude"`, `model: "claude-opus-5-5"`.

## 3. Scope and Explicit Non-Goals

### In Scope
- **Inbox category setting:** Add `"worktreeCleanup"` to `INBOX_CATEGORIES` (`src/shared/inbox/categories.ts`), `INBOX_CATEGORY_COPY` (`src/shared/settings-controls.ts`, gated by `AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID`), and `CATEGORY_GAP_PHRASE` (`src/web/lib/inbox-title-bar.ts`).
- **Inbox fold & daemon figure parity:**
  - Add `kind: "worktree_cleanup"` to `AttentionItem`, `INBOX_SECTION_ORDER` (after `parked_finalization`, before `launch_failure`), `INBOX_CATEGORY_OF_KIND` (`worktree_cleanup: "worktreeCleanup"`), and `foldAttention()` (`src/shared/inbox/fold.ts`).
  - Emit 1 consolidated item (counting `1` in `AttentionFold.total` / `asks`) when `worktreeCleanupAttention.issues.length > 0 && worktreeCleanupAttention.pendingQuestion === null`.
  - Update `attentionDismissalKeys` to hash `[resurfaceRevision, ...sorted(issue.id, issue.reason, issue.cleanable)]` under `itemId: "worktree-cleanup"`.
  - Update `inboxFigures` (`src/shared/inbox/figures.ts`), `computeInboxFigures` (`src/server/inbox-figures.ts`), and `src/web/lib/inbox-split.ts` (group `"answer"`, label `"Worktree cleanup"`).
- **Retire static `postNotice` atomically:**
  - Stop calling `reports.postNotice` for worktree cleanup in `src/server/worktrees/automatic-cleanup.ts` / `src/server/index.ts`.
  - On daemon startup, mark any legacy unread `mission-control` reports titled `"Worktree cleanup needs you"` read via `ReportManager.markRead(id, "mark-read")`.
- **Browser API helpers (`src/web/lib/api.ts`):**
  - `cleanupInboxWorktrees(itemIds: string[])` -> `POST /api/worktrees/inbox-cleanup`
  - `askInboxWorktreeQuestion(payload: { question: string; itemIds: string[]; selectedIds: string[] })` -> `POST /api/worktrees/inbox-cleanup/question`
- **Actionable UI component (`src/web/components/WorktreeCleanupInboxCard.tsx` + `src/web/styles.css`):**
  - Implements finalized **Variant B: Compact Triage Table** (`docs/mockups/inbox-worktree-cleanup/compact-triage-table.html`):
    - Header with `Mission Control · Worktree cleanup · Last sweep <rel>`, "Updated with your requested detail" badge when `qaHistory.length > 0`, and `Dismiss` button.
    - Returned Q&A banner above the table showing latest `qaHistory` exchange (formatted safely with `<Markdown>`), inspected worktree count, fallback indicator if present, and collapsible prior exchanges.
    - Toolbar with quick-select buttons (`Completed (N)`, `All removable (N)`, `None`) and total reclaimable disk bytes.
    - Dense 5-column aligned table (`Sel` | `Task / Worktree` | `Task Status` | `Why Automatic Cleanup Skipped` | `Size`) with color-coded left row borders:
      - Pre-checks Completed (`done`) tasks only on first appearance; restores `savedSelectedIds` cleanly after Q&A resurface; preserves operator manual toggles across live SSE refreshes.
      - Displays task name, PR chip (`Merged`/`Open`/`Closed`), completion status (`Completed`/`Failed`/`Cancelled`), non-terminal status (`Active · Running`/`Active · Dispatching`/`Hibernated`/`Backlog`), or honest unowned badges (`Unowned · Registered`, `Unknown repo`, `Holding error`).
      - Expandable `<details>` per row listing bounded blocking files (`M`/`??`/etc.), unpushed commit SHAs & subjects, and full worktree path.
      - Non-terminal task rows (`!issue.cleanable`, driven by the shared `isInboxCleanableTaskStatus` predicate) render with a disabled checkbox, excluded from "Clean up all flagged", and an `Open session` button (plus Settings fallback if no session).
    - Freeform question textarea (`Ask a question about these worktrees (optional)`), inline red permanent-deletion warning strip (no second confirmation click), and three actions:
      - **Clean up selected** (danger button; disabled when 0 checked or busy)
      - **Clean up all flagged (N)** (danger-outline button; sends fixed array of all currently rendered `cleanable` IDs)
      - **Respond with question** (muted/disabled while textarea is empty; illuminates with primary accent style and handles `Cmd+Enter` as soon as non-whitespace text is entered)
    - Plus `Settings > Worktrees` link on the right, in-flight cleanup progress indicator, and per-item partial failure alert banner.
- **Inbox & App wiring (`src/web/components/AttentionInbox.tsx`, `src/web/App.tsx`):**
  - Pass `stream.worktreeCleanupAttention` into `AttentionInput`, render `WorktreeCleanupInboxCard` in `AttentionInbox` / `InboxSplitView`, wire `onOpenSession` and `onOpenWorktreeSettings`.
- **Tests & Docs:**
  - Fold & figures unit tests (`test/attention-fold.test.ts`, `test/inbox-figures.test.ts`).
  - Static markup render tests (`test/worktree-cleanup-inbox-card.test.tsx` via `renderToStaticMarkup`).
  - Playwright E2E spec (`e2e/specs/inbox-worktree-cleanup.spec.ts`) using fake git/worktree and fake LLM fixtures, zero model tokens, zero `data-testid`.
  - Documentation updates in `docs/worktrees-and-checks.md` and `docs/ui.md`.

### Explicit Non-Goals
- Do NOT alter Phase 1-3 backend wire schemas or safety invariants.
- Do NOT add `data-testid` attributes anywhere (Oxlint `repository/no-test-ids`).
- Do NOT spend real model tokens in any unit or E2E test.

## 4. Repository Findings & Inherited Contracts

- Inherits `useEventStream().worktreeCleanupAttention`, `POST /api/worktrees/inbox-cleanup`, and `POST /api/worktrees/inbox-cleanup/question` from Phases 1-3.
- `src/web/lib/inbox-title-bar.ts#L255` defines `CATEGORY_GAP_PHRASE: Record<Exclude<InboxCategory, "reports" | "replies">, string>`; adding `"worktreeCleanup"` to `INBOX_CATEGORIES` requires adding its phrase there too.
- `InboxSplitView` (`src/web/components/InboxSplitView.tsx`) automatically advances selection when an active entry leaves `entries` (so setting `pendingQuestion !== null` or resolving the final worktree advances the Inbox cleanly with zero bespoke focus hacks).
- Respect all skin contrast tokens (`--bg`, `--panel`, `--panel-2`, `--border`, `--fg`, `--muted`, `--dim`, `--working`, `--idle`, `--attention`, `--danger`, `--purple`) so the card looks sharp across Default, Daylight, Paper, Blueprint, and Neon Dusk skins (`test/skins.test.ts`).

## 5. Implementation Steps (Execution Order)

1. **Inbox category & fold integration:**
   - Add `"worktreeCleanup"` to `src/shared/inbox/categories.ts`, `src/shared/settings-controls.ts`, and `src/web/lib/inbox-title-bar.ts`.
   - Add `worktree_cleanup` to `src/shared/inbox/fold.ts`, `src/shared/inbox/figures.ts`, `src/server/inbox-figures.ts`, and `src/web/lib/inbox-split.ts`.
2. **Retire legacy static notice:**
   - Remove the `this.deps.notice(...)` call from `WorktreeSweep.record()` (keeping `noticeDigest` schema field tolerated for older persisted blobs) and mark legacy unread `"Worktree cleanup needs you"` notices read on daemon startup via `ReportManager.markRead(id, "mark-read")`.
3. **Browser API client (`src/web/lib/api.ts`):**
   - Add `cleanupInboxWorktrees(itemIds)` and `askInboxWorktreeQuestion(input)`.
4. **Build `WorktreeCleanupInboxCard.tsx` & styles (`src/web/styles.css`):**
   - Implement finalized Variant B Compact Triage Table layout, selection state reconciliation (pre-checking completed tasks, restoring `savedSelectedIds` on resurface, dropping removed IDs without clobbering user toggles), expandable file/commit details, Q&A banner, freeform composer with illuminated **Respond with question** (`Cmd+Enter`), red warning strip, single-click **Clean up selected** / **Clean up all flagged (N)**, in-flight state, and partial-failure alert.
   - Ensure full keyboard accessibility and role/label semantics (`aria-label` on checkboxes naming each task/worktree, `role="alert"` for errors, `role="note"` for red warning).
5. **Wire `AttentionInbox.tsx` & `App.tsx`:**
   - Feed `stream.worktreeCleanupAttention` into `AttentionInput`, add `"worktree_cleanup"` to `SECTION_TITLES` (`"Worktree cleanup"`), `KIND_GLYPHS`, `inboxSubject`, and `renderEntry`, passing `onOpenSession` and `onOpenWorktreeSettings`.
6. **Tests & documentation:**
   - Add unit tests for fold, daemon figures parity, dismissal/resurface, and `renderToStaticMarkup` card rendering.
   - Add `e2e/specs/inbox-worktree-cleanup.spec.ts` covering the full browser flow (pre-checked defaults, row expand, selective cleanup, snapshot-bound Clean up all, active-task lock, Respond with question illumination + advance + resurface with fake LLM, cross-surface sync with Settings > Worktrees, and Settings > Inbox category toggle).
   - Update `docs/worktrees-and-checks.md` and `docs/ui.md` (with zero em dashes!).

## 6. Data, API, and Compatibility Details

- Existing `ui.inbox.categories` blobs without `worktreeCleanup` default to `true` via `inboxCategoryOn`.
- Turning off `Worktree cleanup` in Settings > Inbox hides the Inbox item and decrements `asks` without resolving or deleting any worktrees.
- Legacy unread `"Worktree cleanup needs you"` reports are marked read once on startup; no report history is deleted.

## 7. Tests and Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/attention-fold.test.ts test/inbox-figures.test.ts test/worktree-cleanup-inbox-card.test.tsx test/settings-controls.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npx playwright test e2e/specs/inbox-worktree-cleanup.spec.ts
node scripts/check-doc-links.mjs
```

## 8. Merge and Exit Criteria

- Live `worktree_cleanup` item appears in **To answer**, counts accurately in `asks` (browser + daemon tray parity), and auto-withdraws when resolved from either Inbox or Settings > Worktrees.
- Finalized Variant B Compact Triage Table matches all settled decisions: pre-checked completed tasks only, expandable file/commit details, inline red warning, no second confirmation click, snapshot-bound "Clean up all flagged", active-task lock, and illuminated **Respond with question** advance-and-resurface loop.
- Static `reports.postNotice` for worktree cleanup is retired and legacy unread notices do not duplicate the new card.
- All unit, render, E2E, lint, typecheck, build, smoke, and doc-link checks pass.

## 9. Downstream Handoff

- Final implementation phase of `inbox-worktree-cleanup`. Upon merge, the full feature ships directly under the existing default-on `automatic-worktree-cleanup` flag per the operator-approved preview-flag exception recorded in `plan.md` (Interview Round 1, review `cd83e62d-be24-40d5-a7d5-088ac604d2cc`). Rollback paths: toggle **Settings > Inbox > Worktree cleanup** off per operator (keeps sweeps active), disable `automatic-worktree-cleanup` to kill-switch the Inbox card, both endpoints, Q&A job, and sweeps, or revert Phase 4 alone to restore legacy static `postNotice` notices while leaving Phases 1-3 inert.

## 10. Cross-Phase Audit Record

- **Audit check 1 (Category exhaustiveness):** Verified `CATEGORY_GAP_PHRASE` in `src/web/lib/inbox-title-bar.ts#L255` and `INBOX_CATEGORY_COPY` in `src/shared/settings-controls.ts` are updated together with `INBOX_CATEGORIES` in Phase 4.
- **Audit check 2 (Standing instruction compliance):** Scheduled on `agent: "claude"`, `model: "claude-opus-5-5"` because this phase owns the UI components.
- **Audit check 3 (Requirement coverage):** Every requirement from `plan.md` and every settled decision from Interview Rounds 1 & 2, Plan Review 1, and Q&A Follow-up is owned by Phases 1-4 with zero gaps or duplicate owners.
