# Phase 2: Attention Inbox Fold, Alerts and Away Digest, SystemAlertCard UI, Settings, E2E, and Docs

## 1. Outcome and Value

Deliver the complete operator-facing Attention Inbox, badge, Alerts/Away digest, Settings, and end-to-end verified experience for Mission Control's generic **System alerts**:
- `system_alert` rows in **To answer** (counted in amber `to answer` badge, tray, and dock; never `toRead` or `bySession`), with one entry and card per active `(source, key)` alert.
- Full `SystemAlertCard` UI offering plain summary, occurrence count and first/last timestamps, collapsible technical details, **Fix with agent** (switching to **Open session** while active), optional **Retry** and Settings deep-link (`openSettingsAnchor`), **Remind me later** (sessionless Snoozed tab row + **Show now**), and **Acknowledge**.
- `Settings > Inbox` category toggle (**System alerts**, default on when flag is enabled) and `Settings > Alerts` opt-in OS desktop alert switch (default off), plus Away return digest integration by default.
- Focused unit tests, built-daemon Playwright E2E spec (`e2e/specs/system-notifications.spec.ts`), and user documentation updates.

Merging Phase 2 completes the entire generic mechanism and unblocks the follow-up task **"Database backup failures raise an inbox notification"**.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Phase 1 ([phase-1-core-service-and-remediation.md](phase-1-core-service-and-remediation.md)) merged to `main`.
- **Repository:** `mission-control` only.
- **Model requirement:** Scheduled with `claude` / `claude-opus-5-6` per repository standing instructions for tasks with UI components.

---

## 3. Scope and Explicit Non-Goals

### In Scope
- Shared Inbox fold, categories, actions, and figures (`src/shared/inbox/categories.ts`, `fold.ts`, `figures.ts`, `src/shared/inbox.ts`, `src/server/inbox-figures.ts`, `src/web/lib/inbox-title-bar.ts`).
- Alerts engine, opt-in OS desktop notifications, and Away digest (`src/shared/protocol.ts`, `src/shared/alerts.ts`, `src/shared/away-buffer.ts`, `src/server/away/watcher.ts`, `src/server/registry.ts` `awayScopeView`, `src/web/useNotifier.ts`).
- Settings onboarding (`src/shared/settings-controls.ts`, `src/server/session-settings-owners.ts`, `src/web/components/AlertBar.tsx`, `InboxSettingsPanel` integration).
- Browser API client and UI (`src/web/api.ts`, `src/web/components/SystemAlertCard.tsx`, `src/web/components/AttentionInbox.tsx`, `src/web/components/InboxSplitView.tsx`, `src/web/lib/inbox-split.ts`, `src/web/components/ReviewSnooze.tsx`, `src/web/App.tsx`, `src/web/styles.css`).
- Test-env-gated E2E fixture hook for triggering mock system notifications without spending model tokens.
- Unit tests (`test/system-alert-inbox.test.ts`), Playwright E2E spec (`e2e/specs/system-notifications.spec.ts`), and docs (`docs/attention-and-alerts.md`, `docs/feature-flags.md`).

### Explicit Non-Goals
- Do **not** wire database backups or any real daemon error source (owned by **"Database backup failures raise an inbox notification"** and future tasks).
- Do **not** add `data-testid` or `getByTestId` anywhere (Oxlint `repository/no-test-ids`).
- Do **not** add a new topbar page segment or alter unrelated Inbox sections.

---

## 4. Repository Findings and Inherited Contracts

### Inherited from Phase 1
- `SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications"` (`src/shared/feature-flag-registry.ts`).
- `SystemNotification`, `SystemNotificationSettingsLink`, `systemAlertItemId`, `isSystemAlertSnoozeId` (`src/shared/system-notifications.ts`).
- `"system-alert"` snooze rule (`src/shared/protocol.ts`) and snooze routes (`src/server/routes.ts`).
- `useEventStream().systemNotifications: ReadonlyMap<string, SystemNotification>` and `system_notification_upsert` / `system_notification_remove` SSE events.
- `POST /api/system-notifications/:id/{acknowledge,fix,retry}` HTTP routes.

### Verified Codebase Nuances
- `src/web/lib/inbox-split.ts:128` (`entrySubjectKey`) currently reads `entry.reminder.session.id` assuming every `SnoozedReminder` has a `session`. Must guard `"session" in entry.reminder ? entry.reminder.session.id : null`.
- `src/web/components/ReviewSnooze.tsx:346` (`SnoozedReminderInboxRow`) currently calls `useAgentName(row.session)` and `useSessionSubject(row.session)` unconditionally. Must branch cleanly for `row.kind === "system_alert"` before calling session hooks (never call hooks conditionally; split into a small subcomponent for sessionless snoozed reminders).
- `src/shared/alerts.ts:266` (`shouldDeliver`) automatically enforces opt-in OS delivery when `AlertNotifyClass` maps to `alerts.notify.systemAlerts: false`, while `AwayWatcher` still buffers alerts for the return digest.
- `src/web/App.tsx:1492` already provides `openSettingsAnchor(category: SettingsCategoryId, anchor: string)` which navigates to `#/settings/<category>` and scrolls/flashes `[data-anchor="${anchor}"]`.
- Every card button must be declared in `INBOX_ACTIONS` (`src/shared/inbox.ts`) and rendered through `InboxActionButton`.

---

## 5. File- and Component-Level Implementation Steps

1. **Inbox Categories, Fold, Actions, and Figures:**
   - `src/shared/inbox/categories.ts`: add `"systemAlerts"` to `INBOX_CATEGORIES`.
   - `src/shared/inbox/fold.ts`:
     - Add `{ kind: "system_alert"; id: string; notification: SystemNotification }` to `AttentionItem`.
     - Insert `"system_alert"` into `INBOX_SECTION_ORDER` directly after `"worktree_cleanup"` and before `"launch_failure"`.
     - Map `system_alert: "systemAlerts"` in `INBOX_CATEGORY_OF_KIND`.
     - Add `SnoozedSystemAlertRow` (`{ kind: "system_alert"; id: string; notification: SystemNotification; until: number }`) to `SnoozedReminder` and `snoozedSystemAlerts?: SnoozedSystemAlertRow[]` to `AttentionFold`.
     - Accept `systemNotifications?: readonly SystemNotification[]` in `AttentionInput`.
     - Implement `attentionDismissalKeys` case for `system_alert` (`{ itemId: item.id, occurrence: String(item.notification.occurrenceRevision) }`).
     - In `foldAttention`, when `inboxCategoryOn(input.categories, "systemAlerts")` is true, iterate active `systemNotifications`: if snoozed (`rule === "system-alert"` and `now < snooze.until`), push to `snoozedSystemAlerts`; else if not dismissed, emit `system_alert` row and increment `total` by `1`.
   - `src/shared/inbox/figures.ts` & `src/server/inbox-figures.ts`:
     - Add `case "system_alert": break;` in `inboxFigures` (counted in `asks` and `blocking`, no `bySession` entry) and include `fold.snoozedSystemAlerts?.length ?? 0` in `snoozed`.
     - Pass `systemNotifications` from `Registry` into `foldInbox` (`src/server/inbox-figures.ts` & `src/server/registry.ts`).
   - `src/shared/inbox.ts`: register click-only actions in `INBOX_ACTIONS`: `fix-system-alert`, `retry-system-alert`, `open-system-alert-settings`, `acknowledge-system-alert`, `toggle-system-alert-details`.
   - `src/web/lib/inbox-title-bar.ts`: handle `system_alert` in `claimedSessions` (returns `[]`) and add `systemAlerts` phrase in `CATEGORY_GAP_PHRASE`.

2. **Settings, Alerts Engine, OS Notifications, and Away Digest:**
   - `src/shared/protocol.ts`: add `systemAlerts: false` to `UI_CONFIG_DEFAULTS.alerts.notify`, `UiConfigSchema`, and `UiConfigPatchSchema`.
   - `src/shared/settings-controls.ts` & `src/server/session-settings-owners.ts`:
     - Add `systemAlerts` to `INBOX_CATEGORY_COPY` (`label: "System alerts"`, `featureFlag: SYSTEM_NOTIFICATIONS_FLAG_ID`).
     - Register `alerts.notify.systemAlerts` with `requiredFlags: [SYSTEM_NOTIFICATIONS_FLAG_ID]` and clear description ("Desktop alerts for new Mission Control system alerts").
   - `src/web/components/AlertBar.tsx`: add `systemAlerts` switch to `NOTIFY_SWITCHES`, shown only when `useFeatureFlag(SYSTEM_NOTIFICATIONS_FLAG_ID)` is true.
   - `src/shared/alerts.ts`:
     - Add `"system-alert"` to `AlertKind` and `AlertNotifyClass`, add `systemAlerts: boolean` to `NotifySwitches`, map `"system-alert": "systemAlerts"` in `SWITCH_FOR`, add `systemNotificationId?: string` to `Alert`, and add `systemNotifications?: readonly SystemNotification[]` to `AlertScope`.
     - In `detectAlerts(prev, next)`: edge-trigger when a notification's `id` is new or its `occurrenceRevision` increased (never on collapsed repeats with the same revision), setting `kind: "system-alert"`, `notify: "system-alert"`, `severity: "attention"`, `sessionId: null`, `systemNotificationId: n.id`.
   - `src/shared/away-buffer.ts` & `src/server/away/watcher.ts` & `src/server/registry.ts`:
     - Subscribe `AwayWatcher` to `"system_notification_upsert"` and `"system_notification_remove"`.
     - Include `systemNotifications` in `awayScopeView()`.
     - Format `kind === "system-alert"` lines cleanly in `away-buffer.ts` so they appear in the Away return digest by default.
   - `src/web/useNotifier.ts`: when a `"system-alert"` OS notification is clicked, open the Attention Inbox focused on `systemAlertItemId(alert.systemNotificationId)`.

3. **Browser API Client and Inbox UI (`src/web/`):**
   - `src/web/api.ts`: add `acknowledgeSystemNotification(id)`, `fixSystemNotification(id)`, and `retrySystemNotification(id)`.
   - `src/web/components/SystemAlertCard.tsx`:
     - Renders source badge (`notification.sourceLabel`), alert headline (`notification.title`), occurrence metadata (`Failed N times · first seen ... · last ...` or `First seen ...` when `occurrenceCount === 1`), plain `summary`, and collapsible technical `details` (`<pre>` with selectable text, bounded height with scroll).
     - Renders controls via `InboxActionButton`:
       - Primary: **Fix with agent** (when `canFix` and no live session) or **Open session** (when `remediationSessionId` or active `remediationTaskId` is present), with in-flight disabled state and inline error feedback if launch fails.
       - Optional secondary: **Retry** (when `canRetry`, inline spinner + result/error feedback) and Settings deep-link button (`notification.settingsLink.label`, calls `openSettingsAnchor`).
       - Lifecycle: **Remind me later** (preset snooze menu calling `onRemindLater(itemId, "system-alert", delay)`) and **Acknowledge** (calls `acknowledgeSystemNotification`).
   - `src/web/lib/inbox-split.ts`:
     - Add `system_alert: "System alert"` to `INBOX_SPLIT_KIND_LABELS`, `itemTitle`, and `itemAt` (`notification.lastSeenAt`).
     - Guard `entrySubjectKey` for sessionless `SnoozedReminder`.
     - Merge `fold.snoozedSystemAlerts ?? []` into `reminders` in `inboxSplitEntries` with title `reminder.notification.title` and `at: reminder.notification.lastSeenAt`.
   - `src/web/components/ReviewSnooze.tsx`:
     - Split `SnoozedReminderInboxRow` cleanly so `row.kind === "system_alert"` renders a dedicated sessionless component (`SnoozedSystemAlertRow`) showing kind badge, source label, alert title, snooze return time, and **Show now** without invoking session hooks.
   - `src/web/components/AttentionInbox.tsx`, `src/web/components/InboxSplitView.tsx`, `src/web/App.tsx`, `src/web/styles.css`:
     - Add `system_alert: "System alerts"` to `SECTION_TITLES` and icon map.
     - Wire `systemNotifications` from `useEventStream` into `attentionInput` and `useNotifier` scope.
     - Wire `onOpenSettingsAnchor`, `onAcknowledgeSystemAlert`, `onFixSystemAlert` (opening the returned session and closing Inbox), `onRetrySystemAlert`, and `onOpenSession` into `AttentionInbox` -> `SystemAlertCard`.
     - Include `snoozedSystemAlerts.length` in Inbox snoozed counts and pass `snoozedSystemAlerts` into Snoozed tab rendering.
     - Add minimal scoped CSS in `src/web/styles.css` for `.system-alert-card`, occurrence meta, and bounded scrollable technical details `<pre>`, respecting `.modal` inset rules (`AGENTS.md`).

4. **Test-Only E2E Fixture Seam, Tests, and Docs:**
   - Add a strictly test-env-gated daemon fixture hook (for example, gated on `MISSION_TEST_SYSTEM_NOTIFICATIONS_FIXTURE=1`, refused in normal daemon runs) so `e2e/specs/system-notifications.spec.ts` can register a mock source and invoke `raise()` / `resolve()` against the built daemon with fake agent SDK/CLI fixtures and zero model tokens.
   - Write `test/system-alert-inbox.test.ts` covering `foldAttention`, `inboxFigures`, category toggle, snooze, `detectAlerts`, opt-in OS delivery, and Away digest buffering.
   - Write `e2e/specs/system-notifications.spec.ts` (zero `data-testid`, selecting by role/label/text, calling `expectContentClearsBorder` if opening a modal) exercising all 7 E2E scenarios listed in [plan.md](plan.md).
   - Update `docs/attention-and-alerts.md` and `docs/feature-flags.md`.

---

## 6. Data, API, and Compatibility Details

- **Modal inset rule (`AGENTS.md`):** `SystemAlertCard` sits inside the existing Inbox modal shell; do not re-declare horizontal modal insets on children.
- **Status notice vs actionable card:** System alerts always draw operator controls (**Acknowledge**, **Remind me later**, **Fix with agent**), so they are actionable Inbox cards, never click-to-dismiss status notices.
- **No backup-specific UI:** Zero backup-specific strings, sections, icons, or routes appear anywhere in `src/web/` or `src/shared/`.
- **What's New card prompt (`AGENTS.md`):** Because this is the final implementation phase of a planned user-facing feature, ask the developer once "Should this feature get a 'what's new' card?" before opening the PR (and add an entry to `src/server/whats-new-registry.ts` only if they say yes).

---

## 7. Tests and Verification Commands

Run focused unit tests, build, smoke, Playwright E2E, and static/doc checks:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/system-alert-inbox.test.ts test/attention-pill-invariant.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npx playwright test e2e/specs/system-notifications.spec.ts
node scripts/check-doc-links.mjs
```

---

## 8. Merge and Exit Criteria

- `test/system-alert-inbox.test.ts`, `test/attention-pill-invariant.test.ts`, and `e2e/specs/system-notifications.spec.ts` pass cleanly.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and `node scripts/check-doc-links.mjs` pass.
- Visual/runtime verification of the rendered `SystemAlertCard`, Snoozed tab row, `Settings > Inbox`, and `Settings > Alerts` confirms layout, contrast, and text selection (screenshots attached to the PR, never committed).
- `docs/attention-and-alerts.md` and `docs/feature-flags.md` match the shipped behavior.

---

## 9. Downstream Handoff (for Follow-Up Error Consumers)

Once Phase 2 merges, **"Database backup failures raise an inbox notification"** (and any future error consumer) can plug in with ~10 to 20 lines of server code:
1. Call `systemNotifications.registerSource({ id, label, buildFixBrief, retry })` once at daemon startup.
2. Call `systemNotifications.raise({ source, key, fingerprint, title, summary, details, context, settingsLink, canFix })` when an eligible operator-actionable or persistent failure occurs (or `queueBootSystemNotification` / `recordBootSystemNotificationFile` during early pre-DB startup).
3. Call `systemNotifications.resolve(source, key)` when the condition clears.

Consumers never touch Inbox UI, SSE frames, snoozes, Alerts, Away digest, or feature-flag checks.

---

## 10. Cross-Phase Audit Record

- **Audit 1 (Phase 1 -> Phase 2 alignment):** Confirmed Phase 1 provides `SYSTEM_NOTIFICATIONS_FLAG_ID`, `src/shared/system-notifications.ts`, `"system-alert"` in `ATTENTION_SNOOZE_RULES`, `useEventStream().systemNotifications`, and `/api/system-notifications/:id/{acknowledge,fix,retry}`. Verified Phase 2 owns all Inbox fold/figure/category/action registries, Settings onboarding (`protocol.ts`, `settings-controls.ts`, `session-settings-owners.ts`, `AlertBar.tsx`), Alerts/Away integration, `SystemAlertCard`, sessionless `SnoozedReminder` handling (`inbox-split.ts`, `ReviewSnooze.tsx`), Playwright E2E spec, and docs. Every requirement from [plan.md](plan.md) is owned by exactly one phase with zero overlaps or gaps.
