# Phase 1: Core Persistence, Service, Source Registry, and Repo-less Remediation Chat

## 1. Outcome and Value

Deliver the complete daemon-side foundation and shared wire contracts for Mission Control's generic system alerts mechanism:
- Preview feature flag (`system-notifications`), browser-safe shared data contracts, and `"system-alert"` snooze rule validation.
- Durable SQLite storage (`system_notifications`, schema migration v190) plus early-boot / pre-DB handoff ingestion.
- Lightweight typed source registry (`registerSource`) paired with `raise()`, `resolve()`, `acknowledge()`, single-flight `retry()`, and deduplicated repo-less troubleshooting chat launching (`workspaceKind: "remediation-workspace"`).
- Live SSE snapshot and incremental events (`system_notification_upsert`, `system_notification_remove`), HTTP routes gated behind `system-notifications`, and exhaustive `useEventStream` hydration.

After Phase 1 merges, the repository builds, typechecks, lints, and runs with zero user-visible changes while the preview flag is off, and every backend contract required by Phase 2 (Inbox UI, Alerts/Away, Settings, E2E) and future error consumers is tested and stable.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Planning PR (`docs/plans/system-inbox-notifications/`) merged to `main`.
- **Repository:** `mission-control` only.

---

## 3. Scope and Explicit Non-Goals

### In Scope
- `SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications"` preview flag in `src/shared/feature-flag-registry.ts`.
- Browser-safe shared types, Zod schemas, and key helpers in `src/shared/system-notifications.ts`.
- Widening `Task.workspaceKind` and `TaskSummary.workspaceKind` to `"resident-workspace" | "remediation-workspace" | null` and updating `taskHasRepository()` (`src/shared/task.ts`) and DB decoding (`src/server/db.ts`).
- SQLite schema migration v190 (`system_notifications` table + index).
- `src/server/system-notifications/` (`registry.ts`, `boot-handoff.ts`, `remediation.ts`, `service.ts`, `routes.ts`).
- `SYSTEM_REMEDIATION_TASK_CREATE` capability symbol and `createRemediationChat` helper in `src/server/tasks.ts`.
- `"system-alert"` snooze rule in `src/shared/protocol.ts`, `forgetSystemNotificationAttention` in `src/server/attention-snoozes.ts`, and `requireSnoozes` / `snoozeGate` wiring in `src/server/routes.ts`.
- Registry snapshot & SSE publishing (`src/server/registry.ts`, `src/shared/types.ts`, `src/web/useEventStream.ts`) + live flag-toggle sync + daemon startup wiring in `src/server/index.ts`.
- Unit and route tests (`test/system-notifications.test.ts`, `test/remediation-workspace.test.ts`) and `docs/database-and-migrations.md` update.

### Explicit Non-Goals (Owned by Phase 2 or Follow-Up Tasks)
- Do **not** wire database backups or any other real daemon error source (that belongs to **"Database backup failures raise an inbox notification"**).
- Do **not** modify `foldAttention`, `INBOX_CATEGORIES`, `INBOX_ACTIONS`, `AlertKind`/`NotifySwitches`, `Settings > Inbox`, `Settings > Alerts`, `AwayWatcher`, or React Inbox components (`SystemAlertCard`, `AttentionInbox`, `ReviewSnooze`). Those all land together in Phase 2.

---

## 4. Repository Findings and Inherited Contracts

- `src/server/db.ts` is currently at `CURRENT_DATABASE_SCHEMA_VERSION = 189`. Add v190 cleanly next to its index creation (`AGENTS.md`: keep schema migrations next to their upgrade path).
- `src/server/db.ts:10554` decodes `workspace_kind` with an explicit literal check (`r.workspace_kind === "resident-workspace"`). Update this to preserve `"remediation-workspace"` as well.
- `src/shared/task.ts:909` owns `taskHasRepository(task)`. All ~40 Git/worktree callers in `Dispatcher`, `Registry`, `TaskManager`, diffs, and cleanup gate on it.
- `TaskManager.create` (`src/server/tasks.ts:4027`) resolves default harness via `resolveTaskAgent("chat")` when `input.agent` is omitted, and `Dispatcher` resolves default model, effort, and runtime at launch time. Add a fallback to the first available harness if the configured default is unavailable.
- `src/server/routes.ts` requires request JSON parsing through `parseBody()` (`src/server/http-body.ts`, Oxlint `repository/parse-request-body`).
- `src/web/useEventStream.ts` enforces exhaustive handling of `ServerEvent["type"]`, so adding `system_notification_upsert` and `system_notification_remove` requires updating its `switch` and state map in this phase.

---

## 5. File- and Component-Level Implementation Steps

1. **Feature Flag (`src/shared/feature-flag-registry.ts`):**
   - Export `SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications" as const`.
   - Register its `FeatureFlagDefinition` with `stage: "preview"`, label `"System alerts in Inbox"`, clear description, and search keywords (`["system", "alerts", "notifications", "inbox", "daemon", "errors"]`).

2. **Shared Data Model (`src/shared/system-notifications.ts`):**
   - Keep strictly browser-safe (no `node:` imports).
   - Define Zod schemas and TypeScript interfaces for `SystemNotificationSettingsLink` (validated against `SettingsCategoryId` from `src/shared/settings-registry.ts` and safe anchor pattern `^[a-z0-9-]+/[a-z0-9/_-]+$`), `SystemNotification`, and API response shapes (`SystemNotificationAckResponse`, `SystemNotificationFixResponse`, `SystemNotificationRetryResponse`).
   - Export deterministic ID helpers:
     - `systemNotificationId(source: string, key: string): string` -> `${source}:${key}` (validated safe token chars)
     - `systemAlertItemId(notificationId: string): string` -> `system-alert:${notificationId}`
     - `isSystemAlertSnoozeId(itemId: string): boolean`
   - Export bounds constants (`MAX_TITLE = 160`, `MAX_SUMMARY = 1000`, `MAX_DETAILS = 4000`, `MAX_CONTEXT_BYTES = 8192`).

3. **Snooze Rule & Wire Event Types (`src/shared/protocol.ts`, `src/shared/types.ts`, `src/shared/task.ts`):**
   - In `src/shared/protocol.ts`: add `"system-alert"` to `ATTENTION_SNOOZE_RULES` and allow `row.rule === "system-alert" && isSystemAlertSnoozeId(row.itemId)` in `SnoozeAttentionItemSchema`.
   - In `src/shared/types.ts`:
     - Widen `Task.workspaceKind` and `TaskSummary.workspaceKind` to `"resident-workspace" | "remediation-workspace" | null`.
     - Add `systemNotifications?: SystemNotification[]` to `Snapshot`.
     - Add `{ type: "system_notification_upsert"; notification: SystemNotification }` and `{ type: "system_notification_remove"; id: string }` to `ServerEvent`.
   - In `src/shared/task.ts`: update `taskHasRepository` so `{ kind: "chat", workspaceKind: "remediation-workspace" }` returns `false` (alongside `{ kind: "resident", workspaceKind: "resident-workspace" }`).

4. **SQLite Migration v190 & Task Decode (`src/server/db.ts`):**
   - Bump `CURRENT_DATABASE_SCHEMA_VERSION` from `189` to `190`.
   - Add v190 migration creating `system_notifications` and `idx_system_notifications_status` (exact DDL in [plan.md](plan.md)).
   - Update `tasks` row decoding (`workspace_kind`) to decode `"remediation-workspace"` alongside `"resident-workspace"`.

5. **Repo-less Remediation Task Creation (`src/server/tasks.ts`):**
   - Export internal capability symbol `SYSTEM_REMEDIATION_TASK_CREATE`.
   - Extend `TaskManager.create` internal options to accept `remediation?: { workspaceDir: string }` (setting `workspaceKind: "remediation-workspace"` and allowing `kind: "chat"` without `MANUAL_DISPATCH_TASK_CREATE` when `SYSTEM_REMEDIATION_TASK_CREATE` is passed).
   - Resolve harness via `resolveTaskAgent("chat")` with fallback to the first available enabled harness if the configured default is unavailable; leave `model`, `effort`, and `workflowId` unset/null so `Dispatcher` uses operator defaults.

6. **Snooze Cleanup Helper (`src/server/attention-snoozes.ts`):**
   - Add `forgetSystemNotificationAttention(notificationId: string, announce: () => void): void` deleting any `attention_snoozes` row for `systemAlertItemId(notificationId)` (and any `attention_dismissals` row for that itemId) inside one transaction, announcing once if rows changed.

7. **System Notifications Subsystem (`src/server/system-notifications/`):**
   - `registry.ts`: `SystemNotificationSourceRegistry` (`registerSource`, `getSource`, `listSources`, duplicate-id guard).
   - `boot-handoff.ts`: bounded in-memory buffer (`queueBootSystemNotification`, max 32 entries) and atomic file handoff (`recordBootSystemNotificationFile` -> `$MISSION_HOME/diagnostics/boot-notifications.json`), plus `drainBootSystemNotifications()` that reads, clears, and unlinks safely without throwing on corruption.
   - `remediation.ts`:
     - Creates `$MISSION_HOME/remediation/<sanitized-id>/` with mode `0o700`.
     - Composes the server-authored brief combining source `buildFixBrief(record)` (or safe generic fallback when unregistered) with standardized incident metadata (`sourceLabel`, `title`, `summary`, `occurrenceCount`, `firstSeenAt`, `lastSeenAt`, `details`, `STATE_DIR`, `daemon.log`) and explicit safety instructions requiring read-only diagnosis first and operator confirmation before destructive actions.
     - Single-flight `fixesInFlight` deduplication map + checks `remediation_task_id` via `registry.getTask` (`isActiveTask(task.status)`) before spawning.
   - `service.ts`: `SystemNotificationService`:
     - `raise(input)`: validates & truncates bounds, runs transaction implementing the exact state machine (`open` -> increment count; `acknowledged` with same fingerprint -> silent increment; `acknowledged` with new fingerprint -> reopen + bump `occurrenceRevision` + clear snooze; `resolved` -> fresh incident `count = 1` + bump `occurrenceRevision`), persists even when preview flag is off, and publishes `system_notification_upsert` only when `featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID)` is true.
     - `resolve(source, key)`: marks `resolved`, clears `remediation_task_id` link, calls `forgetSystemNotificationAttention`, publishes `system_notification_remove` when flag is on.
     - `acknowledge(id)`: marks `acknowledged`, stores `acknowledged_fingerprint = fingerprint`, clears active snooze, publishes `system_notification_remove` when flag is on.
     - `retry(id)`: single-flight per-id `retriesInFlight` map invoking `descriptor.retry(record)` (returns `{ status: 404 | 400 | 409 | 200 }`).
     - `startFix(id)`: delegates to `remediation.ts`, persists `remediation_task_id`, returns `{ ok: true, task, sessionId, existing }`.
     - `listOpen()`: projects open rows with live `canRetry` (from source registry) and live `remediationSessionId` (resolved from `registry.getTask(remediationTaskId)`).
     - `pruneOldResolved()`: prunes resolved rows older than 30 days on startup.
     - `ingestBootHandoff()`: ingests pre-DB boot notifications through `raise()`.
     - Subscribes to `registry` task events to push `system_notification_upsert` when a linked remediation task gains a `sessionId` or terminates (clearing `remediation_task_id` on terminal status while the alert stays open).
     - Subscribes to `onFeatureFlagsChanged` so toggling `system-notifications` on publishes current open notifications and toggling off removes them from live clients.
   - `routes.ts`: Hono routes `POST /api/system-notifications/:id/acknowledge`, `/fix`, `/retry`, all gated by `requireFeature(SYSTEM_NOTIFICATIONS_FLAG_ID)` and using `parseBody()`.

8. **Daemon & Registry Wiring (`src/server/registry.ts`, `src/server/routes.ts`, `src/server/index.ts`, `src/web/useEventStream.ts`):**
   - `src/server/registry.ts`: accept `systemNotificationsReader` (mirroring `worktreeCleanupAttentionReader`), include `systemNotifications` in `snapshot()` when flag is on, add `upsertSystemNotification` / `removeSystemNotification` emit helpers.
   - `src/server/routes.ts`: mount `system-notifications/routes.ts`; update `requireSnoozes` and `snoozeGate` for `"system-alert"` gated on `SYSTEM_NOTIFICATIONS_FLAG_ID` (skip `"unstuck"` achievement for `"system-alert"`).
   - `src/server/index.ts`: instantiate `SystemNotificationService`, register it on `registry` and `buildApp` deps, run `pruneOldResolved()` and `ingestBootHandoff()` at startup.
   - `src/web/useEventStream.ts`: add `systemNotifications` state (`ReadonlyMap<string, SystemNotification>`), hydrate from `snapshot.systemNotifications`, handle `system_notification_upsert` and `system_notification_remove` in the exhaustive `switch`, and export `systemNotifications`.

9. **Tests and Docs:**
   - Write `test/system-notifications.test.ts` and `test/remediation-workspace.test.ts` (using `--import ./test/setup-state.mjs` and `tempDir` from `test/temp-root.mjs`, never bare `tmpdir()`).
   - Document `system_notifications` schema and early-boot handoff in `docs/database-and-migrations.md`.

---

## 6. Data, API, and Compatibility Details

- **Database safety:** Upgrading existing v189 databases creates `system_notifications` and its index without modifying existing tables. Existing `tasks` rows with `workspace_kind = NULL` or `"resident-workspace"` behave identically.
- **Flag-off safety:** When `system-notifications` is off, `POST /api/system-notifications/*` returns `404`, `"system-alert"` snoozes are refused, `snapshot().systemNotifications` is omitted, and no SSE frames are emitted. Persisted raises remain durable so enabling the flag reveals active alerts immediately.
- **Security:** `buildFixBrief` and `retry` live strictly in the server-side `SystemNotificationSourceRegistry`; HTTP requests never carry prompt text, filesystem paths, or shell commands.

---

## 7. Tests and Verification Commands

Run focused tests and static checks:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/system-notifications.test.ts test/remediation-workspace.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
```

---

## 8. Merge and Exit Criteria

- All focused unit/route tests in `test/system-notifications.test.ts` and `test/remediation-workspace.test.ts` pass.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- Zero real error sources are wired yet; no UI regressions when `system-notifications` is off.
- `docs/database-and-migrations.md` matches the v190 schema and passes `node scripts/check-doc-links.mjs`.

---

## 9. Downstream Handoff (for Phase 2)

Phase 2 relies on and must not break these Phase 1 contracts:
- `SYSTEM_NOTIFICATIONS_FLAG_ID` (`"system-notifications"`) in `src/shared/feature-flag-registry.ts`.
- `SystemNotification`, `SystemNotificationSettingsLink`, `systemAlertItemId`, and `isSystemAlertSnoozeId` in `src/shared/system-notifications.ts`.
- `"system-alert"` in `ATTENTION_SNOOZE_RULES` (`src/shared/protocol.ts`) and `/api/attention/snoozes` support when `SYSTEM_NOTIFICATIONS_FLAG_ID` is on.
- `useEventStream().systemNotifications: ReadonlyMap<string, SystemNotification>` and `registry` snapshot/SSE events (`system_notification_upsert`, `system_notification_remove`).
- HTTP endpoints `POST /api/system-notifications/:id/{acknowledge,fix,retry}`.

---

## 10. Cross-Phase Audit Record

- **Audit 1 (initial decomposition):** Verified `CURRENT_DATABASE_SCHEMA_VERSION = 189` in `src/server/db.ts`, `taskHasRepository` in `src/shared/task.ts`, `workspace_kind` decoding in `src/server/db.ts:10554`, and exhaustive `ServerEvent` switch in `src/web/useEventStream.ts`. Moved `alerts.notify.systemAlerts` and `inbox.categories.systemAlerts` out of Phase 1 into Phase 2 so all settings-onboarding guards (`protocol.ts`, `settings-controls.ts`, `session-settings-owners.ts`, UI panels) stay atomic in Phase 2.
