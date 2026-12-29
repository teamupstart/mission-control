# Generic Mission Control System Alerts in the Attention Inbox

## Goal

Provide a generic, reusable daemon-side notification mechanism so Mission Control can automatically raise actionable error alerts in the Attention Inbox without an active agent session. Any daemon subsystem can raise, update, and auto-clear alerts with minimal boilerplate, while operators can inspect details, acknowledge or snooze alerts, jump to relevant Settings or run a server-side retry, or spawn an interactive repo-less troubleshooting agent to diagnose and fix the problem.

The motivating first consumer is failed database backups (for example, insufficient disk space), which will be wired in the separate follow-up task **"Database backup failures raise an inbox notification"**. This plan designs and delivers the generic mechanism only, with zero backup-specific inbox sections and zero error sources wired yet.

---

## Settled Decisions

This plan was scoped across two Grill interview rounds and finalized in Plan Review 1. Every product, UX, persistence, developer-API, and delivery choice below is settled by the operator.

| # | Decision | Settled Answer |
| --- | --- | --- |
| R1.1 | Inbox placement and badge counting | Dedicated generic kind (`system_alert`) in **To answer** (counts in amber `to answer` badge, tray, and dock; own `Settings > Inbox` category toggle). |
| R1.2 | Error eligibility threshold | Operator-actionable or persistent failures only (degrades durability, safety, or core automation and needs human action or persists past retries). Transient glitches stay in `daemon.log` or status dots. |
| R1.3 | Repeating failures and Acknowledge | Collapse by `(source, key)` updated in place with count and timestamps. Acknowledging stays quiet on identical repeats until the failure reason/fingerprint changes or the source recovers and fails again. |
| R1.4 | Auto-resolution on recovery | Auto-clear automatically when the error source reports recovery. |
| R1.5 | Path-forward / fix action | Spawn an interactive repo-less troubleshooting chat session (deduplicated per active alert), plus optional secondary Settings deep-link and/or direct daemon Retry handler. |
| R1.6 | OS desktop alerts and Away digest | Inbox, badge, and Away return digest by default; OS desktop alerts off by default (configurable in `Settings > Alerts`). |
| R1.7 | Feature flag posture | Ship behind a new preview feature flag (`system-notifications`). |
| R1.8 | Consumer scope in this work | Build only the generic mechanism here (zero wired error sources). Database backups stay in the follow-up task; existing `ReportManager.postNotice` informational notices stay in Reports. |
| R2.1 | Troubleshooting harness and model | Use the operator's configured default dispatch harness and model (falling back to the first available harness). |
| R2.2 | Troubleshooting workspace and safety | Dedicated repo-less workspace (`$MISSION_HOME/remediation/<id>`), normal interactive permissions, and a server-authored brief requiring confirmation before destructive changes (such as deleting files). |
| R2.3 | Card state after spawning an agent | Keep the notification card open and switch its button to **Open session** while the session is live; revert if the session exits without resolving the alert. |
| R2.4 | Snooze support | Support **Remind me later** alongside **Acknowledge**, reusing `attention_snoozes` (auto-clear cancels active snoozes on recovery). |
| R2.5 | UI section and category name | **System alerts** (card kind label: `System alert`, category key: `systemAlerts`). |
| R2.6 | Layout for multiple active errors | One inbox entry and card per active `(source, key)` notification. |
| R2.7 | Persistence and early-boot errors | Dedicated SQLite table (`system_notifications`) plus a lightweight early-boot handoff hook for pre-DB startup failures. |
| R2.8 | Developer API for new error sources | Lightweight typed source registry (`registerSource`) paired with `raise()` and `resolve()`. |
| P1.1 | Follow-up delivery (Plan Review 1) | **Create phased implementation plan** (decomposed in [phased-plan.md](phased-plan.md) into two sequential phases, with Phase 2 added as a dependency of **"Database backup failures raise an inbox notification"**). |

---

## Eligibility Contract: Which Errors Warrant a System Alert

Future tasks adopting this mechanism must apply a strict bar so **To answer** remains high-signal:

### Qualifies for a System Alert
- Failures that silently degrade **durability, data safety, or core automation** (for example: scheduled or pre-migration database backups failing, state storage errors, unrecoverable background sync failures).
- Failures that **require operator intervention** (such as freeing disk space, repairing permissions, fixing a broken configuration) or **persist past automatic retries/backoff**.
- Daemon-level failures that have **no owning live agent session** to report them.

### Does Not Qualify
- Transient single-attempt glitches that self-heal on the next retry (log to `daemon.log` and track via existing status dots until persistent or operator-actionable).
- Informational, one-time notices that need no remediation (keep using `ReportManager.postNotice` under **To read / Reports**).
- Session-owned, workflow-owned, or worktree-cleanup-owned problems that already have dedicated inbox kinds (`session_reviews`, `workflow_run`, `worktree_cleanup`, `launch_failure`).

---

## Architecture Overview

### End-to-End Flow

```mermaid
flowchart LR
  SRC["Daemon Error Source\n(10-20 lines via registry)"] -->|"raise() / resolve()"| SVC["SystemNotificationService"]
  BOOT["Early-Boot Handoff\n(pre-DB queue / JSON file)"] -->|"ingest after openDb()"| SVC
  SVC --> DB[("SQLite:\nsystem_notifications\n+ attention_snoozes")]
  SVC --> REG["Registry Snapshot & SSE\n(system_notification_upsert/remove)"]
  REG --> FOLD["foldAttention()\n(kind: system_alert, To answer)"]
  REG --> AWAY["Away Watcher & Alerts\n(Away digest on; OS alert opt-in)"]
  FOLD --> UI["Attention Inbox\n(SystemAlertCard)"]
  UI -->|"Fix with agent"| REM["Repo-less Chat Task\n(workspaceKind: remediation-workspace)"]
  UI -->|"Retry / Ack / Snooze"| API["System Notification Routes"]
  UI -->|"Settings link"| SET["openSettingsAnchor()"]
  API --> SVC
```

### Notification Lifecycle and Repeat Handling

```mermaid
stateDiagram-v2
  [*] --> Open: raise(source, key, fingerprint)
  Open --> Open: repeat raise() -> increment count, update lastSeenAt
  Open --> Snoozed: Remind me later (attention_snoozes)
  Snoozed --> Open: snooze expires / Show now / fingerprint changes
  Snoozed --> Resolved: resolve(source, key) -> clear snooze
  Open --> Acknowledged: Acknowledge -> store acknowledgedFingerprint
  Acknowledged --> Acknowledged: raise() with SAME fingerprint -> increment count silently
  Acknowledged --> Open: raise() with NEW fingerprint -> bump revision, resurface
  Open --> Resolved: resolve(source, key) -> auto-clear
  Acknowledged --> Resolved: resolve(source, key) -> reset streak
  Resolved --> Open: future raise() -> fresh incident (count = 1)
```

---

## Shared Data Model and Wire Contracts

Create a browser-safe shared module `src/shared/system-notifications.ts` (zero `node:` imports) validated with Zod:

```ts
export interface SystemNotificationSettingsLink {
  /** Target category in SETTINGS_CATEGORIES (validated against SettingsCategoryId). */
  category: SettingsCategoryId;
  /** Target settings anchor, e.g. "storage/backups". */
  anchor: string;
  /** Button text shown on the card, e.g. "Open backup settings". */
  label: string;
}

export interface SystemNotification {
  /** Stable deterministic id: `${source}:${key}` (bounded, URL-safe). */
  id: string;
  /** Registered source identifier, e.g. "database-backup". */
  source: string;
  /** Source-scoped deduplication key, e.g. "scheduled". */
  key: string;
  /** Human-readable source label shown on the card, e.g. "Database backup". */
  sourceLabel: string;
  /** Concise headline shown in Inbox list and card header (<= 160 chars). */
  title: string;
  /** Plain-language explanation of what failed and why (<= 1,000 chars). */
  summary: string;
  /** Optional bounded technical details shown in an expandable section (<= 4,000 chars). */
  details: string | null;
  /** Stable fingerprint of the failure reason for repeat/ack suppression. */
  fingerprint: string;
  /** Monotonic integer incremented on each fresh incident or fingerprint reopen. */
  occurrenceRevision: number;
  /** Total failures collapsed into the current incident streak. */
  occurrenceCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Optional Settings deep-link. */
  settingsLink: SystemNotificationSettingsLink | null;
  /** True when the card can launch a troubleshooting chat session. */
  canFix: boolean;
  /** True when the registered source exposes a server-side retry handler. */
  canRetry: boolean;
  /** Active troubleshooting task id, if a live remediation session is linked. */
  remediationTaskId: string | null;
  /** Active troubleshooting session id, resolved from live task state when available. */
  remediationSessionId: string | null;
}
```

### Item and Snooze Keys
- Inbox item id: `system-alert:${notification.id}` via shared helper `systemAlertItemId(id)`.
- Snooze rule: add `"system-alert"` to `ATTENTION_SNOOZE_RULES` in `src/shared/protocol.ts`, validating `itemId` with `isSystemAlertSnoozeId(itemId)`.
- Dismissal key in `attentionDismissalKeys(item)`: `{ itemId: systemAlertItemId(notification.id), occurrence: String(notification.occurrenceRevision) }`. Primary acknowledgment uses the dedicated `POST /api/system-notifications/:id/acknowledge` route so fingerprint suppression persists in `system_notifications` rather than relying solely on `attention_dismissals`.

### SSE and Snapshot Wire Contract (`src/shared/types.ts`, `src/server/registry.ts`, `src/web/useEventStream.ts`)
- Add `systemNotifications?: SystemNotification[]` to the initial `Snapshot` payload (omitted / empty when `system-notifications` is off).
- Add two incremental `ServerEvent` frames:
  - `{ type: "system_notification_upsert"; notification: SystemNotification }`
  - `{ type: "system_notification_remove"; id: string }`
- When the `system-notifications` preview flag flips on, publish current open notifications; when it flips off, clear them from client state (matching the `worktree_cleanup` and `workflow_run` live flag-toggle contract).

---

## Persistence and Early-Boot Handoff

### SQLite Schema (`src/server/db.ts`, Schema Migration v190)

Add table `system_notifications` inside the v190 upgrade path (migration kept right next to its `CREATE INDEX` statements per `AGENTS.md`):

```sql
CREATE TABLE IF NOT EXISTS system_notifications (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  source_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  fingerprint TEXT NOT NULL,
  acknowledged_fingerprint TEXT,
  occurrence_revision INTEGER NOT NULL DEFAULT 1,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  details TEXT,
  context_json TEXT,
  settings_link_json TEXT,
  can_fix INTEGER NOT NULL DEFAULT 1,
  remediation_task_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  acknowledged_at INTEGER,
  resolved_at INTEGER,
  UNIQUE(source, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_system_notifications_status
  ON system_notifications(status, last_seen_at DESC);
```

- `context_json` stores bounded, JSON-serializable structured metadata supplied by the error source (<= 8 KB) so `buildFixBrief(record)` and `retry(record)` have full structured context even after a daemon restart.
- Retaining `acknowledged` and `resolved` rows (bounded/pruned if resolved older than 30 days) guarantees that repeating failures across daemon restarts still respect `acknowledged_fingerprint` and preserve `occurrence_count` and `first_seen_at`.

### Early-Boot / Pre-DB Handoff (`src/server/system-notifications/boot-handoff.ts`)

Some failures occur before `openDb()` returns or before `SystemNotificationService` is constructed (for example, a pre-migration backup error in a path where the daemon can still start and report it, or an early initialization failure). Provide two lightweight pre-DB recording paths:
1. **In-process boot buffer:** `queueBootSystemNotification(input)` appends to a bounded in-memory array (max 32 entries) during startup before the service initializes.
2. **File handoff (`$MISSION_HOME/diagnostics/boot-notifications.json`):** `recordBootSystemNotificationFile(input)` atomically writes/appends a bounded JSON list for failures recorded before a restart or from a pre-DB helper.
3. **Startup ingestion:** Once `openDb()` and `SystemNotificationService` initialize (and after sources register), `service.ingestBootHandoff()` feeds queued entries through `raise()`, deletes the consumed handoff file atomically, and logs (never throws) on malformed entries.

---

## Developer API and Typed Source Registry

Create `src/server/system-notifications/` with:
- `registry.ts`: `SystemNotificationSourceRegistry`
- `service.ts`: `SystemNotificationService`
- `boot-handoff.ts`: early-boot buffer and file handoff
- `remediation.ts`: repo-less troubleshooting task launcher and brief composer
- `routes.ts`: HTTP routes registered in `src/server/routes.ts`

### Source Registration Contract

```ts
export interface SystemNotificationSourceDescriptor<TContext = Record<string, unknown>> {
  /** Stable kebab-case identifier, e.g. "database-backup". */
  readonly id: string;
  /** Display label shown on the card, e.g. "Database backup". */
  readonly label: string;
  /**
   * Server-authored troubleshooting prompt builder. Runs when the operator clicks
   * "Fix with agent". Never accepts browser-supplied prompt text.
   */
  buildFixBrief?: (record: StoredSystemNotification<TContext>) => string;
  /**
   * Optional direct server-side retry handler. Should re-attempt the operation and
   * call resolve() on success (or raise() on renewed failure).
   */
  retry?: (record: StoredSystemNotification<TContext>) => Promise<{ ok: boolean; message?: string }>;
}
```

### Raising and Resolving

```ts
systemNotifications.raise({
  source: "database-backup",
  key: "scheduled",
  fingerprint: classifyBackupFailureFingerprint(error), // e.g. "ENOSPC" or normalized reason
  title: "Scheduled database backup failed",
  summary: "Not enough free disk space to capture a database backup (need 17.4 GB, 14.1 GB available).",
  details: error.message,
  context: { kind: "scheduled", backupDir: DATABASE_BACKUPS_DIR, dbPath: DB_PATH },
  settingsLink: { category: "storage", anchor: "storage/backups", label: "Open backup settings" },
  canFix: true,
});

// On recovery (for example, inside recordSuccess):
systemNotifications.resolve("database-backup", "scheduled");
```

### Fallback and Safety Guarantees
- **Unregistered source after restart or downgrade:** `canRetry` evaluates to `false` (no retry callback exists), and `Fix with agent` falls back to a safe generic server-built brief assembled from `title`, `summary`, `details`, and `$MISSION_HOME`.
- **Single-flight Retry:** Per-notification `retriesInFlight` map prevents duplicate concurrent retry calls and returns HTTP 409 if a retry is already running.
- **No consumer flag branching required:** `raise()` and `resolve()` always persist state safely even when `system-notifications` is off, while SSE publishing, HTTP routes, Inbox folding, and Alerts remain gated on `featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID)`. Turning the flag on immediately reveals any ongoing unresolved failures without restarting the daemon.

---

## Repo-less Troubleshooting Chat Session ("Fix with agent")

Daemon errors live on the host machine (for example, `~/.mission-control/backups/database`) rather than inside a user Git repository. Today `taskHasRepository()` (`src/shared/task.ts:909`) returns `false` only for `resident` tasks with `workspaceKind === "resident-workspace"`.

### Clean Extension of the Existing `workspaceKind` Seam
1. **Shared types (`src/shared/types.ts`, `src/shared/task.ts`):**
   - Widen `Task.workspaceKind` and `TaskSummary.workspaceKind` to `"resident-workspace" | "remediation-workspace" | null`.
   - Update `taskHasRepository(task)` so it returns `false` for both resident workspaces (`kind === "resident"` and `workspaceKind === "resident-workspace"`) and remediation chats (`kind === "chat"` and `workspaceKind === "remediation-workspace"`).
   - Because ~40 callers across `Dispatcher`, `Registry`, `TaskManager`, diffs, worktree cleanup, and SDK supervisor already gate Git/worktree behavior on `taskHasRepository(task)`, a `remediation-workspace` chat automatically skips Git worktree provisioning, repo skills, and repo teardown while keeping full interactive chat functionality.
2. **Database decoding (`src/server/db.ts:10554`):**
   - Widen the `workspace_kind` column decode helper to preserve `"remediation-workspace"` alongside `"resident-workspace"`.
3. **Internal Task Creation (`src/server/tasks.ts`, `src/server/system-notifications/remediation.ts`):**
   - Add an internal capability symbol `SYSTEM_REMEDIATION_TASK_CREATE` in `src/server/tasks.ts` (parallel to `RESIDENT_LAUNCH_TASK_CREATE`) and a narrow `createRemediationChat` helper.
   - Workspace directory: create `$MISSION_HOME/remediation/<sanitized-notification-id>/` (with `0o700` permissions) and set it as `repoRoot` (the session `cwd`).
   - Harness, model, effort, runtime: omit explicit `agent`, `model`, and `effort` so `TaskManager.create` uses `resolveTaskAgent("chat")` (the operator's configured default dispatch harness, falling back to the first available harness if the default is unavailable) and `Dispatcher` resolves default model, effort, and runtime at launch time.
   - `workflowId: null`, `kind: "chat"`, normal interactive permissions.
4. **Server-Authored Diagnostic Brief and Safety Posture:**
   - Wraps the source's `buildFixBrief(record)` (or the generic fallback brief) in a standard remediation header containing:
     - Source label, alert title, plain summary, occurrence count, `firstSeenAt`/`lastSeenAt`, and bounded technical details.
     - Relevant Mission Control home path (`STATE_DIR`) and `daemon.log` location.
     - Explicit safety instructions: **diagnose the root cause first using read-only checks; explain what you found and ask the operator for confirmation before deleting files, altering configuration, or running any destructive command.**
5. **Deduplication and Card State Tracking:**
   - Guard `startFix(id)` with a per-notification `fixesInFlight` promise map (matching `startLaunchFailureReport` in `src/server/routes.ts:11923`).
   - Persist `remediation_task_id` on the `system_notifications` row.
   - If `remediation_task_id` points to an active task (`isActiveTask(task.status)`), return `{ ok: true, task, sessionId: task.sessionId, existing: true }` without spawning a second session.
   - Subscribe to `registry` task/session events: as soon as the task receives a `sessionId`, broadcast `system_notification_upsert` so the card switches its button to **Open session**. When the task transitions to a terminal status (`done`, `failed`, `cancelled`) while the alert is still `open`, clear `remediation_task_id` and broadcast `system_notification_upsert` so the button reverts to **Fix with agent**.

---

## HTTP Routes (`src/server/system-notifications/routes.ts`)

All routes parse JSON bodies via `parseBody()` (`src/server/http-body.ts`) and gate on `requireFeature(SYSTEM_NOTIFICATIONS_FLAG_ID)` (returning 404 while the preview flag is off):

| Method and Path | Behavior |
| --- | --- |
| `POST /api/system-notifications/:id/acknowledge` | Marks the notification `acknowledged` for its current `fingerprint`, clears any active snooze, and broadcasts `system_notification_remove`. |
| `POST /api/system-notifications/:id/fix` | Deduplicated launch of (or lookup for) the repo-less remediation chat session; returns `{ ok: true, task, sessionId, existing }`. |
| `POST /api/system-notifications/:id/retry` | Single-flight execution of the source's registered `retry` handler (404 if unknown, 400 if source has no retry handler, 409 if retry already in flight); returns `{ ok, message? }`. |

Snoozing reuses the existing routes in `src/server/routes.ts`:
- `POST /api/attention/snoozes` with `{ itemId: "system-alert:<id>", rule: "system-alert", delay }`
- `DELETE /api/attention/snoozes/:itemId` (**Show now**)
- Update `requireSnoozes` and `snoozeGate` in `src/server/routes.ts` to accept `"system-alert"` when `SYSTEM_NOTIFICATIONS_FLAG_ID` is enabled (and skip the `"unstuck"` achievement counter for `"system-alert"`).

---

## Attention Inbox, Badges, Alerts, Away Digest, and Settings

### Feature Flag (`src/shared/feature-flag-registry.ts`)
- Add `SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications" as const` at stage `"preview"` (default off), label `"System alerts in Inbox"`, description explaining automatic Mission Control error alerts in To answer with acknowledge, snooze, and troubleshooting agent actions.

### Shared Inbox Fold and Figures
- `src/shared/inbox/categories.ts`: add `"systemAlerts"` to `INBOX_CATEGORIES`.
- `src/shared/inbox/fold.ts`:
  - Add `{ kind: "system_alert"; id: string; notification: SystemNotification }` to `AttentionItem`.
  - Place `"system_alert"` in `INBOX_SECTION_ORDER` directly after `"worktree_cleanup"` and before `"launch_failure"` (inside **To answer**).
  - Map `system_alert: "systemAlerts"` in `INBOX_CATEGORY_OF_KIND`.
  - Add `SnoozedSystemAlertRow` to `SnoozedReminder` and `snoozedSystemAlerts?: SnoozedSystemAlertRow[]` to `AttentionFold`.
  - Filter active notifications by `inboxCategoryOn(input.categories, "systemAlerts")`, active snoozes (`rule === "system-alert"`), and dismissals; each active notification adds `1` to `fold.total` (counted in `asks` and `blocking`, never `toRead` or `bySession`).
- `src/shared/inbox/figures.ts` & `src/server/inbox-figures.ts`:
  - Handle `case "system_alert": break;` in `inboxFigures` and add `fold.snoozedSystemAlerts?.length ?? 0` to `snoozed`.
  - Pass live `systemNotifications` from `Registry` into `foldInbox` so daemon tray/dock badges match the dashboard exactly.
- `src/web/lib/inbox-title-bar.ts`: handle `system_alert` in `claimedSessions` (returns `[]`) and add `systemAlerts` phrase in `CATEGORY_GAP_PHRASE`.

### Inbox Actions and UI Card (`src/shared/inbox.ts`, `src/web/components/SystemAlertCard.tsx`)
- Declare click-only actions in `INBOX_ACTIONS` (`src/shared/inbox.ts`):
  - `fix-system-alert` ("Fix with agent", drawn as "Open session" when active)
  - `retry-system-alert` ("Retry")
  - `open-system-alert-settings` ("Open settings", drawn with the link's label)
  - `acknowledge-system-alert` ("Acknowledge")
  - `toggle-system-alert-details` ("Show technical details")
  - Reuse existing `remind-later` and `show-now` actions for Snooze.
- Card presentation (`SystemAlertCard.tsx`) inside `AttentionInbox.tsx` and `InboxSplitView.tsx`:
  - Section title: **System alerts**; kind badge: **System alert**; one entry per active notification.
  - Header shows alert title, source badge (e.g. `Database backup`), and occurrence metadata (`Failed 3 times · first seen 2h ago · last 5m ago`).
  - Body shows plain-language `summary` and an optional collapsible technical details disclosure (`<pre>` with selectable text, bounded height with scroll).
  - Action row uses `InboxActionButton`:
    - Primary button: **Fix with agent** (switches to **Open session** while a live remediation task is linked, opening that session directly).
    - Optional secondary buttons: **Retry** (when `canRetry`, shows in-flight spinner and inline failure note if retry fails) and Settings deep-link button (calls `openSettingsAnchor(link.category, link.anchor)`).
    - Lifecycle controls: **Remind me later** (preset snooze menu) and **Acknowledge**.
- Sessionless `SnoozedReminder` support:
  - Update `entrySubjectKey` in `src/web/lib/inbox-split.ts` to guard `"session" in entry.reminder` before reading `.session.id`.
  - Update `SnoozedReminderInboxRow` in `src/web/components/ReviewSnooze.tsx` to render a clean sessionless layout (source badge, alert title, snooze return time, and **Show now**) when `row.kind === "system_alert"`.

### Settings, OS Desktop Alerts, and Away Digest
- **Settings > Inbox (`src/shared/settings-controls.ts`, `InboxSettingsPanel.tsx`):**
  - Add `systemAlerts` category copy ("System alerts") gated on `SYSTEM_NOTIFICATIONS_FLAG_ID` (defaults on when the preview flag is enabled).
- **Settings > Alerts (`src/shared/protocol.ts`, `src/shared/settings-controls.ts`, `src/server/session-settings-owners.ts`, `src/web/components/AlertBar.tsx`):**
  - Add `systemAlerts: false` (default off) to `UI_CONFIG_DEFAULTS.alerts.notify`, `UiConfigSchema`, `UiConfigPatchSchema`, `session-settings-owners.ts`, and `NOTIFY_SWITCHES` (gated on `SYSTEM_NOTIFICATIONS_FLAG_ID`).
- **Alert Engine and Away Digest (`src/shared/alerts.ts`, `src/web/useNotifier.ts`, `src/server/away/watcher.ts`, `src/shared/away-buffer.ts`):**
  - Add `"system-alert"` to `AlertKind` and `AlertNotifyClass`, mapped to `alerts.notify.systemAlerts` in `SWITCH_FOR`.
  - Add `systemNotifications?: readonly SystemNotification[]` to `AlertScope` and edge-trigger in `detectAlerts(prev, next)` whenever a notification appears as a new `id` or a higher `occurrenceRevision` (never on collapsed repeats with the same revision).
  - Because `shouldDeliver` checks `notify.systemAlerts`, OS desktop notifications stay off by default and fire on first occurrence / reopen when enabled; clicking the OS notification deep-links into Inbox focused on `system-alert:<id>`.
  - `AwayWatcher` subscribes to `system_notification_upsert`/`remove` and includes `systemNotifications` in `awayScopeView()`, so Away buffers system alerts and surfaces them in the Away return digest by default.

---

## Follow-up Consumer Compatibility ("Database backup failures raise an inbox notification")

Although this plan does not wire database backups, its contracts directly satisfy the follow-up task:
- **Scheduled backups:** `DatabaseBackupService` (or a listener on `databaseBackups.onChange`) calls `systemNotifications.raise({ source: "database-backup", key: "scheduled", ... })` when `status.scheduled.failingSince !== null`, with a fingerprint derived from the normalized error class/reason, and `systemNotifications.resolve("database-backup", "scheduled")` inside `recordSuccess()`.
- **Pre-migration backups where the daemon can still report them:** call `queueBootSystemNotification(...)` or `recordBootSystemNotificationFile(...)` before `openDb()` completes; `ingestBootHandoff()` raises it once the daemon finishes starting.
- **Path forward:** registers `"database-backup"` in `SystemNotificationSourceRegistry` with `buildFixBrief` (passing backup directory, DB path, required/available bytes, and retention hints), optional `retry` calling `databaseBackups.captureScheduled()`, and `settingsLink: { category: "storage", anchor: "storage/backups", label: "Open backup settings" }`.
- **Dependency linkage:** The implementation is decomposed in [phased-plan.md](phased-plan.md) into two sequential phases; Phase 2 is added as a dependency of **"Database backup failures raise an inbox notification"**.

---

## Verification Plan

### Unit Tests (`test/`, `node:test` + `node:assert/strict`)
1. `test/system-notifications.test.ts` (Phase 1):
   - `raise()` inserts new alert, collapses repeats by `(source, key)` updating `occurrenceCount` and `lastSeenAt`, preserves `firstSeenAt`.
   - `acknowledge()` hides alert and suppresses identical-fingerprint repeats; changed fingerprint bumps `occurrenceRevision` and re-opens alert; `resolve()` followed by new `raise()` starts a fresh incident (`occurrenceCount = 1`).
   - `resolve()` auto-clears open and acknowledged alerts and clears active snoozes.
   - Restart persistence across fresh DB open (`schema v190`) and `ingestBootHandoff()` (both in-memory buffer and atomic JSON file cleanup).
   - Single-flight `retry()` (409 while in flight, 400 when unregistered) and safe generic fallback brief when source is unregistered.
   - Flag-off contract: routes return 404, snapshot omits `systemNotifications`, `raise()`/`resolve()` persist silently without emitting SSE frames, and toggling flag on exposes live alerts.
2. `test/remediation-workspace.test.ts` (Phase 1):
   - `taskHasRepository()` returns `false` for `{ kind: "chat", workspaceKind: "remediation-workspace" }` and `true` for regular chats.
   - `db.ts` round-trips `workspace_kind = "remediation-workspace"`.
   - `startFix()` creates `$MISSION_HOME/remediation/<id>`, resolves default dispatch harness (`resolveTaskAgent("chat")`), deduplicates concurrent/repeated clicks, updates `remediationSessionId`, and reverts the card link when the task terminates without resolving the alert.
3. `test/system-alert-inbox.test.ts` (Phase 2):
   - `foldAttention()` places `system_alert` in `To answer` after `worktree_cleanup` and before `launch_failure`, counts each alert in `fold.total` and `inboxFigures.asks`/`blocking` (never `toRead` or `bySession`).
   - Category toggle (`systemAlerts: false`) hides alerts from fold and counts.
   - Snooze (`rule: "system-alert"`) moves row to `snoozedSystemAlerts` and `snoozed` count, and clears when expired or resolved.
   - `detectAlerts()` edge-triggers on new `id` and bumped `occurrenceRevision`, ignores collapsed repeats, respects `alerts.notify.systemAlerts: false` for OS delivery, and buffers into Away digest by default.

### Playwright End-to-End Spec (`e2e/specs/system-notifications.spec.ts`, Phase 2)
- Built dashboard + built daemon with fake agent SDK/CLI fixtures (zero model tokens, zero `data-testid`, selecting by role/label/text).
- Uses an E2E-only daemon test fixture hook (gated on test env) to register a mock error source and trigger `raise()` / `resolve()` with configurable fingerprint and retry outcome.
- Verifies end-to-end:
  1. Preview flag off -> Inbox shows no System alerts; enabling `system-notifications` shows active alert in **To answer** and increments the title bar `to answer` badge.
  2. Card displays title, source label, summary, occurrence count, and expandable technical details.
  3. Clicking **Retry** triggers the registered handler and updates feedback; clicking Settings link navigates to the target Settings anchor.
  4. Clicking **Fix with agent** spawns one deduplicated repo-less chat session, opens it, and switches the card button to **Open session**.
  5. **Remind me later** moves the alert to **Snoozed** (rendering sessionless row) and **Show now** returns it to **To answer**.
  6. **Acknowledge** removes the card; repeating the same fingerprint stays quiet; raising a changed fingerprint re-surfaces the card; calling `resolve()` auto-clears the card and badge.
  7. `Settings > Inbox` category toggle hides/shows System alerts, and `Settings > Alerts` exposes the opt-in OS alert toggle defaulting to off.

### Documentation Updates
- Update `docs/database-and-migrations.md` with the `system_notifications` table and early-boot handoff contract (Phase 1).
- Update `docs/attention-and-alerts.md` with the **System alerts** section, eligibility contract, repeat/acknowledge semantics, snooze, and Away/OS alert behavior (Phase 2).
- Update `docs/feature-flags.md` with `system-notifications` (Phase 2).
