# Phased Implementation Plan: Generic Mission Control System Alerts

## Source Plan and Incorporated Decisions

- **Source plan:** [plan.md](plan.md) (managed plan `system-inbox-notifications`, revision 2).
- **Human decisions incorporated:** All 16 decisions from Grill Rounds 1 and 2 (`R1.1` through `R2.8`) plus Plan Review 1 (`P1.1`: **Create phased implementation plan**, approve revision 1).
- **Downstream consumer task:** **"Database backup failures raise an inbox notification"** (will depend directly on Phase 2 so it starts only once the entire generic mechanism is merged to `main`).
- **Repository scope:** Single repository (`mission-control`). Every phase opens one pull request in `mission-control`.

---

## Repository Findings and Verified Seams

Codebase verification confirmed the exact seams that keep both phases clean and compatible:

1. **Repo-less workspace seam (`src/shared/task.ts:909`, `src/shared/types.ts:2733`, `src/server/db.ts:10554`):**
   - `taskHasRepository(task)` gates Git worktree provisioning, repo skills, diffs, and cleanup across ~40 callers. Widening `Task.workspaceKind` to `"resident-workspace" | "remediation-workspace" | null` and returning `false` from `taskHasRepository` for `chat` + `"remediation-workspace"` cleanly enables repo-less troubleshooting chats without parallel launch code.
   - `TaskManager.create` already resolves the operator's default `chat` harness via `resolveTaskAgent("chat")` when `input.agent` is omitted, and `Dispatcher` resolves default model, effort, and runtime at launch time.
2. **Database migration version (`src/server/db.ts:607`):**
   - `CURRENT_DATABASE_SCHEMA_VERSION` is currently `189`. Phase 1 adds migration `190` creating `system_notifications` and its status index in the same upgrade step.
3. **Compile-time exhaustiveness boundaries:**
   - `src/web/useEventStream.ts` switches exhaustively on `ServerEvent["type"]`. Phase 1 therefore adds the `system_notification_upsert` / `system_notification_remove` cases and `systemNotifications` state directly to `useEventStream.ts` so Phase 1 passes `npm run typecheck` and `npm run build` cleanly.
   - `src/shared/inbox/fold.ts` (`INBOX_SECTION_ORDER`, `INBOX_CATEGORY_OF_KIND`), `src/shared/inbox/figures.ts`, `src/shared/alerts.ts`, `src/shared/settings-controls.ts`, `src/server/session-settings-owners.ts`, and `src/web/components/AlertBar.tsx` are tightly coupled by compile-time exhaustiveness and setting-onboarding coverage tests. Keeping **all** of Inbox fold, Alerts/Away, Settings controls, and UI together in Phase 2 avoids temporary dead settings keys or partial fold wiring.
4. **Sessionless snooze rows (`src/web/lib/inbox-split.ts:128`, `src/web/components/ReviewSnooze.tsx:346`):**
   - Both `entrySubjectKey` and `SnoozedReminderInboxRow` currently assume every `SnoozedReminder` has a live `session`. Phase 2 updates both cleanly for `kind: "system_alert"`.
5. **UI task model rule (standing repository instruction):**
   - Phase 2 includes UI components (`SystemAlertCard`, `AttentionInbox`, `InboxSplitView`, `ReviewSnooze`, `AlertBar`, `Settings`) and is therefore scheduled with `agent: "claude"` and `model: "claude-opus-5-6"` (Claude Opus 5.5 or higher).

---

## Sizing Estimate and Phase-Count Rationale

- **Estimated non-test production code:** **1,600 to 2,000 lines** across shared contracts (~430 lines), server persistence/service/remediation/routes (~890 lines), and Inbox/Alerts/Settings/React UI (~510 lines), plus ~900 to 1,200 lines of unit and Playwright E2E tests.
- **Phase count:** **2 sequential phases** (the minimum coherent split above the 200-line threshold):
  - Combining everything into one phase would produce a ~2,800+ line diff across 35+ files spanning SQLite migration v190, `TaskManager`/`Dispatcher` repo-less workspace semantics, HTTP routes, Inbox fold/snoozes/figures, Away/OS alerts, Settings onboarding, React card UI, and Playwright E2E tests, reducing reviewability and increasing merge risk.
  - Splitting into 2 vertical phases gives one crisp backend + contract + remediation merge boundary (Phase 1) and one complete user-facing Inbox + Alerts + Settings + UI + E2E vertical slice (Phase 2). Neither phase is test-only, prep-only, or doc-only; each merges with the repository fully operable and its own verification passing.

---

## Phase Summary Table

| Phase | File | Goal | Direct Prerequisites | Estimated Non-Test LOC | Concurrency Group |
| --- | --- | --- | --- | --- | --- |
| Phase 1 | [phase-1-core-service-and-remediation.md](phase-1-core-service-and-remediation.md) | Preview flag, shared contracts, SQLite v190, `SystemNotificationService` + typed source registry + boot handoff, repo-less `remediation-workspace` chat launcher, HTTP routes, SSE/snapshot wiring, and unit/route tests | Planning PR merged | 950 to 1,150 | Group A |
| Phase 2 | [phase-2-inbox-alerts-and-ui.md](phase-2-inbox-alerts-and-ui.md) | Attention Inbox fold (`system_alert` in To answer), `inboxFigures` & tray counts, sessionless Snooze rows, `SystemAlertCard` UI, Settings > Inbox & Settings > Alerts toggles, Away digest & opt-in OS alerts, unit + Playwright E2E tests, and user docs | Phase 1 | 650 to 850 | Group B |

---

## Dependency Graph and Merge Order

```mermaid
flowchart LR
  PLAN["Planning PR\n(docs/plans/system-inbox-notifications/)"] --> P1["Phase 1:\nCore service, persistence,\nand repo-less remediation"]
  P1 --> P2["Phase 2:\nInbox fold, Alerts/Away,\nSystemAlertCard UI, and E2E"]
  P2 --> FOLLOWUP["Follow-up Task:\nDatabase backup failures raise\nan inbox notification"]
```

- **Concurrency groups:** Strictly sequential (`Group A: Phase 1` -> `Group B: Phase 2`). Phase 2 consumes Phase 1's shared types (`src/shared/system-notifications.ts`), feature flag (`SYSTEM_NOTIFICATIONS_FLAG_ID`), SSE events (`useEventStream.systemNotifications`), snooze rule (`"system-alert"`), and HTTP routes (`/api/system-notifications/:id/*`).
- **Merge order:**
  1. Planning PR (this session) merges to `main`, publishing the plan Markdown files and releasing Phase 1.
  2. Phase 1 merges to `main`, releasing Phase 2.
  3. Phase 2 merges to `main`, releasing **"Database backup failures raise an inbox notification"** (together with its existing dependency on the scheduled backup bugfix task).

---

## Cross-Phase Contracts

Contracts locked by Phase 1 and consumed by Phase 2 (must not be broken without updating both phases):

1. **Feature flag id:** `SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications"` exported from `src/shared/feature-flag-registry.ts` (stage `"preview"`, default off).
2. **Shared data contract (`src/shared/system-notifications.ts`):**
   - `SystemNotification` shape (`id`, `source`, `key`, `sourceLabel`, `title`, `summary`, `details`, `fingerprint`, `occurrenceRevision`, `occurrenceCount`, `firstSeenAt`, `lastSeenAt`, `settingsLink`, `canFix`, `canRetry`, `remediationTaskId`, `remediationSessionId`).
   - Deterministic item ID helpers: `systemAlertItemId(id)` -> `system-alert:${id}` and `isSystemAlertSnoozeId(itemId)`.
3. **Snooze rule (`src/shared/protocol.ts`):** `"system-alert"` registered in `ATTENTION_SNOOZE_RULES`, accepted by `POST /api/attention/snoozes` and `DELETE /api/attention/snoozes/:itemId` when `SYSTEM_NOTIFICATIONS_FLAG_ID` is enabled.
4. **SSE & Snapshot contract:** `Snapshot.systemNotifications?: SystemNotification[]`, `system_notification_upsert`, `system_notification_remove`, hydrated into `useEventStream().systemNotifications: ReadonlyMap<string, SystemNotification>`.
5. **HTTP routes:**
   - `POST /api/system-notifications/:id/acknowledge` -> `{ ok: true }`
   - `POST /api/system-notifications/:id/fix` -> `{ ok: true, task, sessionId, existing }`
   - `POST /api/system-notifications/:id/retry` -> `{ ok: boolean, message?: string }`

---

## Final Verification Strategy

- **Phase 1 gate:** Focused unit/route tests (`test/system-notifications.test.ts`, `test/remediation-workspace.test.ts`), `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke`.
- **Phase 2 gate:** Focused Inbox/Alerts unit tests (`test/system-alert-inbox.test.ts`), built-daemon Playwright E2E spec (`e2e/specs/system-notifications.spec.ts` with fake agent fixtures, zero model tokens, zero `data-testid`), `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and doc link checks (`scripts/check-doc-links.mjs`).
- Full unit and E2E shard matrices run in CI per repository standing instructions.
