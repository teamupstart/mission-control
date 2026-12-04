# Phase 2: Inbox rules and categories

Source: `docs/plans/inbox-title-bar/plan.md` (sections 1, 3a, 6 and 7), plus `phased-plan.md`.

## 1. Outcome

With the new `inbox-title-bar` preview flag on, the operator can:

- choose which kinds of row go into Inbox (**Settings → Inbox**, every category on by default);
- snooze a Stuck row for a preset period, after which it returns, or earlier if a different
  stuck rule fires;
- dismiss a Stuck row so it never returns for that session and rule;
- dismiss a report so it never returns, including later versions that replace it.

The existing inbox (still opened from `to answer`) shows all of this. With the flag off,
nothing changes.

## 2. Entry criteria

Phase 1 has merged: `@shared/inbox` exists, `AttentionInput.categories` is accepted, and
`INBOX_CATEGORIES` is defined.

## 3. Scope

**In scope:**

- Register the flag.
- Add the `inbox.categories` setting and its Settings category.
- Seed the Reports category from `alerts.reportsInInbox`.
- Add the `attention_snoozes` table, its routes, its expiry sweep and the sweep's test seam.
- Extend the fold's attribution rule to hidden Stuck rows.
- Add Stuck Remind me later and rule-scoped Dismiss.
- Add report Dismiss.
- Make mutes notification-only under the flag.
- Write the docs for these.

**Non-goals:**

- The title-bar mark, the `i` key, entry routing and bubbles (Phase 3).
- Daemon figures and the tray (Phase 4).
- ReviewModal deletion.

## 4. Repository findings

- The flag registry is `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts`. Preview,
  opt-in flags there use `stage: "preview"` and `optIn: true`. Gates are `useFeatureFlag`
  (web) and `featureEnabled` (`src/server/feature-flags/index.ts:63`).
- UI settings are declared with `uiField(...)` in `src/server/session-settings-owners.ts`. The
  existing `alerts.reportsInInbox` is at `:156`. `UiConfig` and `UI_CONFIG_DEFAULTS` are in
  `src/shared/protocol.ts` (around `:4672` and `:4887`).
- The Settings categories are in `src/shared/settings-registry.ts`. The **Reports** category
  is at `:230`. Control search entries are in `src/shared/settings-controls.ts`.
- `attention_dismissals` is defined at `src/server/db.ts:5803`, with `item_id` unique.
  `dismissAttentionItems` (`src/server/attention-dismissals.ts:71-96`) deletes and reinserts
  the row for each item id it writes, so two dismissals sharing an item id cannot coexist. Its
  routes are at
  `src/server/routes.ts:10043`. `attention_dismissals_changed` is emitted at
  `src/server/registry.ts:1947`. The client is `src/web/useAttentionDismissals.ts`.
- Question snooze presets are `REVIEW_SNOOZE_DELAYS` in `src/shared/review-snooze.ts:18`.
- Snoozed questions come back through a daemon sweep, not a timer.
  `ReviewManager.startSnoozeClock` runs `sweepSnoozed` once at startup and then every
  `SNOOZE_SWEEP_MS` (15 s), and each woken question emits `review_upsert`
  (`src/server/reviews.ts:59-64`, `:736-759`, started at `src/server/index.ts:1084`). It
  sweeps because a timer measures process time, so a laptop that slept would hold a reminder.
  `request-input-remind-later.spec.ts` verifies a return through Answer now, which takes the
  same wake path.
- The fold claims a session for each row it draws, and the `session_blocked` backstop draws
  only amber sessions nothing claimed (`src/web/lib/attention.ts:686-704`). A dismissed
  question still claims its session (`:527-536`). A dismissed Stuck row stops claiming an amber
  session, so the backstop redraws it as "Waiting on you" (`:665-670`).
- Daemon intervals are tuned for browser specs through launch settings in
  `e2e/fixtures/daemon.ts` (`MISSION_WORKFLOW_SWEEP_MS`, `MISSION_RETRO_SCAN_MS`).
  `inbox-stuck-actions.spec.ts` serves the browser's copy of `/api/away/stalls`, so a Stuck row
  stays in front of a live session for as long as the spec needs.
- Stuck rows use `stallDismissalKey` (key `stuck:<sessionId>`, occurrence of kind plus
  fingerprint), which is now in `@shared/inbox`. Stuck actions are in `src/shared/inbox.ts`
  (`:110-120`) and the Stuck row UI in `InboxSplitView`.
- Reports have `root_id` (`src/server/reports.ts:189`). Report mutes are configured in
  `ReportsSettingsPanel.tsx`. The "Agent reports are listed in the inbox" switch is at
  `src/web/components/AlertBar.tsx:95`.

## 5. Implementation steps

1. **Flag.** Add `INBOX_TITLE_BAR_FLAG_ID = "inbox-title-bar"` to `FEATURE_FLAGS`:
   - label "Inbox in the title bar";
   - `stage: "preview"` and `optIn: true`;
   - keywords `inbox`, `badge`, `title bar` and `questions`.
2. **Setting schema.**
   - Add `inbox: { categories: Record<InboxCategory, boolean> }` to the `UiConfig` Zod schema.
     Each key uses `.default(true)`, so a missing key or object resolves on.
   - Add `inboxCategoriesSeeded: boolean` (default `false`) for the one-time seed.
   - Declare one `uiField("inbox.categories.<category>", "inbox-preferences", …)` per category
     in `session-settings-owners.ts`, with the ordinary operator access policy.
   - Update `docs/session-settings-inventory.md`.
3. **Reports seeding.** When the flag is first observed on and `inboxCategoriesSeeded` is
   `false`, the UI config owner sets `inbox.categories.reports` to `alerts.reportsInInbox` and
   marks the config seeded. This runs once, in the daemon, so every window agrees.
4. **Settings category.**
   - Add `{ id: "inbox", label: "Inbox", group: "sessions" }` to `settings-registry.ts`,
     listed only while the flag is on.
   - Add a panel with one checkbox per category, headed **Inbox categories**. Each checkbox has
     a `settings-controls.ts` entry and a `data-anchor` (`inbox/<category>`).
   - Under the flag, `AlertBar` hides the "Agent reports are listed in the inbox" switch and
     shows a link to **Settings → Inbox**.
5. **Fold wiring (web).**
   - Under the flag, `App.tsx` passes `categories` from the config to `foldAttention` and
     `foldWhileDismissalsUnknown`.
   - It always passes `reports` and `mutedAuthors: undefined`, so mutes no longer hide reports.
   - With the flag off, the existing `reportsInInbox` and mute behaviour is unchanged.
6. **`attention_snoozes`.**
   - Create `attention_snoozes(item_id TEXT PRIMARY KEY, rule TEXT NOT NULL, until INTEGER NOT
     NULL, snoozed_at INTEGER NOT NULL)` beside its upgrade path in `db.ts`, with the next
     schema number and comment.
   - Add routes `GET /api/attention/snoozes`, `POST /api/attention/snoozes` with body
     `{ itemId, rule, delay: ReviewSnoozeDelayId }` (the daemon computes `until` from its own
     clock), and `DELETE /api/attention/snoozes/:itemId` (**Show now**). Bodies are parsed with
     `parseBody`, and the routes are gated by `requireFeature`.
   - A session holds at most one snooze, keyed `stuck:<sessionId>`, so a newer snooze replaces
     an older one. A snooze hides only the rule it names, and any other rule shows the row at
     once, so nothing is lost.
   - Every write emits `attention_dismissals_changed`.
   - Snooze rows for evicted sessions are pruned on `session_remove`.
   - **Expiry.** Extend the same snooze clock: each sweep also deletes the `attention_snoozes`
     rows whose `until` has passed and, when it deleted any, emits
     `attention_dismissals_changed` once. **Show now** clears its snooze through the same
     clear-and-broadcast function.
   - **Test seam.** `startSnoozeClock` reads its interval from `MISSION_SNOOZE_SWEEP_MS`
     (default `SNOOZE_SWEEP_MS`). The Stuck snooze route uses `MISSION_ATTENTION_SNOOZE_DELAY_MS`,
     when set, in place of the chosen preset's length. Both are read once at daemon launch and
     never from a request, are documented with the other launch settings, and are set only
     through a spec's `daemonEnv`.
7. **Stuck snooze in the fold.**
   - Add `AttentionInput.snoozes?: ReadonlyMap<string, { rule: string; until: number }>`.
   - A Stuck row is hidden while `now < until` and its stall's rule kind equals the snoozed
     `rule`. A different rule shows it at once.
   - `inboxFigures` reports `snoozed` as snoozed questions plus active Stuck snoozes, the
     latter only while the Stuck category is on.
   - While the Stuck category is on, the Snoozed tab lists active Stuck snoozes with their
     return time and **Show now**. Turning Stuck off removes them from the tab, its count and
     the `snoozed` figure, and keeps their `attention_snoozes` rows unchanged. Nothing is
     deleted or rescheduled, so turning Stuck on again shows them with the same return time.
   - The client hook is `useAttentionSnoozes`, refetching on `attention_dismissals_changed`.
     That refetch is the browser's expiry trigger. The sweep's broadcast removes the snooze
     from the map, so a persisting stall leaves Snoozed and its row and action count return
     within one sweep, with no other event and no browser timer. The `now < until` check
     stays as a guard.
   - **Attribution.** Under the flag, a Stuck row hidden by a snooze still claims its session,
     so the backstop does not redraw it. This is the rule Phase 1 applies to rows in a
     category that is off.
8. **Stuck Dismiss, scoped to the rule.**
   - Under the flag, a Stuck row's **Dismiss** writes its own attention dismissal, item id
     `stuck:<sessionId>:rule:<kind>`, occurrence `forever`. Add the key helper beside
     `stallDismissalKey` in `@shared/inbox`.
   - Each rule has its own row, so dismissing rule B after rule A leaves A's row in place, and
     neither rule returns for that session.
   - `isStallDismissed` hides a stall when the dismissals map holds
     `stuck:<sessionId>:rule:<stall.kind>`, or when the legacy `stuck:<sessionId>` row matches
     kind plus fingerprint, so dismissals stored before the flag keep working.
   - The rule rows of an evicted session are deleted on `session_remove`, with its snooze.
   - **Attribution.** Under the flag, a Stuck row dismissed for its rule still claims its
     session, amber or not, so the backstop does not redraw it. That replaces today's lapse
     (`attention.ts:665-670`) under the flag only. An amber state that arrives later and has its
     own row is claimed and counted by that row. With the flag off, the lapse is unchanged.
   - A Stuck row gains **Remind me later ▾**, using the shared `REVIEW_SNOOZE_DELAYS` picker.
9. **Report Dismiss.** Under the flag, a report row gains **Dismiss**, which writes an
   attention dismissal `report:<rootId>` with occurrence `forever`. The fold drops every report
   whose root is dismissed. The report stays unread, and its conversation entry is unchanged.
10. **Docs.**
    - `docs/attention-and-alerts.md`: Inbox categories, Stuck snooze and rule-scoped Dismiss,
      report Dismiss, mutes under the flag.
    - `docs/feature-flags.md`: the flag entry.
    - `docs/ui.md`: the Settings → Inbox category.

## 6. Data, API and migration

- **Migration.** A new empty table, so an upgraded database opens with no snoozes. It follows
  the `addColumn` and `CREATE TABLE IF NOT EXISTS` beside-upgrade pattern from `AGENTS.md`.
- **Dismissal keys.** `stuck:<sessionId>:rule:<kind>` and `report:<rootId>` are new item ids,
  and `forever` is a new occurrence value, on an existing table. Existing rows are untouched.
- **Setting key.** `inbox.categories.<category>` is a published key. Never rename it.

## 7. Tests and verification

- **Unit tests:**
  - The schema defaults every category to `true`.
  - The one-time seed copies `reportsInInbox`.
  - The `attention_snoozes` migration runs on an existing fixture database.
  - Snooze routes: HTTP tests with `requireFeature` on and off.
  - The fold hides a snoozed Stuck row until `until`, and shows it on a different rule.
  - With an injected `now`, as `test/review-snooze.test.ts` does for questions, the sweep
    deletes only expired snooze rows, emits `attention_dismissals_changed` once when it deleted
    any and not otherwise, and runs at startup.
  - With a persisting stall, the fold over the snoozes refetched after that sweep shows the
    Stuck row again, and `asks` rises by one.
  - Attribution, with the flag on: an amber Needs you session whose only action is a Stuck
    row gives `asks` 1. Snoozing it gives `asks` 0 and no `session_blocked` row, with the session
    still in Needs you. Dismissing it for its rule does the same. After the sweep clears an
    expired snooze with the stall persisting, `asks` is 1 again. With the flag off, the same
    dismissed fixture is still redrawn as Waiting on you and gives `total` 1. The test asserts
    both values: with every category on, this is the one difference source-plan section 3's
    count contract names between the preview fold's `asks` and today's `total`. With every
    category on and nothing set aside, the two are equal. These fixtures fold over known
    dismissals. Held, through `foldWhileDismissalsUnknown`, a lone pending question gives
    `asks` 0, against 1 over known dismissals.
  - The same contract on a session that is not amber, alongside the amber fixture above: a
    working session whose only item is a Stuck row gives `asks` 1 and a flag-off `total` of 1.
    Snoozing the row gives `asks` 0 while the flag-off `total` stays 1, because today has no
    Stuck snooze. Dismissing it for its rule, then changing its fingerprint within the same
    kind, gives `asks` 0 while the flag-off `total` is 1, because today's kind-plus-fingerprint
    check no longer matches. Clearing both gives 1 and 1 again.
  - The Stuck category and snoozes: with a Stuck snooze active, turning the Stuck category off
    removes it from the Snoozed tab's entries and count and lowers `snoozed` by one, and its
    `attention_snoozes` row is unchanged. Turning Stuck on again restores the entry and the
    figure with the same `until`.
  - The launch settings: unset gives the shipped interval and preset lengths, and set values
    replace them.
  - A `stuck:<sessionId>:rule:<kind>` dismissal hides any fingerprint of that kind, and
    legacy kind-plus-fingerprint dismissals still match.
  - Dismissing rule A, then rule B, on one session leaves both rows stored, and a stall of
    either kind stays hidden.
  - Evicting the session deletes its rule rows and its snooze.
  - A `report:<rootId>` dismissal hides the report and its later `replaces` versions.
  - Mutes do not hide reports under the flag.
  - The settings inventory tests: `session-settings-inventory`, `typed-settings-owners` and
    `mcp-settings`.
- **E2E, new `e2e/specs/inbox-rules.spec.ts`.** Enable the flag through Settings → Feature
  flags, then:
  - turn the **Pipelines** category off and see the pipeline row leave the list, and the
    inbox's **To answer** tab count and the title-bar `to answer` count each drop by one, while
    the "to read" count is unchanged;
    Phase 3 moves the title-bar assertion to the mark's badge; the tab assertion survives both
    phases;
  - make an amber session that only the Waiting on you fallback claims, then post a report
    from it. Dispatch an SDK session and post the Notification hook only, as
    `parkOnPermissionPrompt` in `attention-pills-agree.spec.ts` does. That sets the amber state
    with no terminal pane, so `activePaneDialog` finds no menu and no Parked on a menu
    (`session_dialog`) row claims it. The session has no question or control request either.
    Before the toggle, assert that the Inbox lists it as Waiting on you (the row reads
    "Waiting on you: Claude needs your permission to use Bash", as
    `attention-inbox-dismiss.spec.ts` checks), that no Parked on a menu row exists for it, and
    that its report is listed. Turn the **Reports** category off: the report row leaves and the
    Inbox header's "to read" count drops, while the same Waiting on you row stays and the **To
    answer** tab count and the title-bar `to answer` count are unchanged. Turn Reports on
    again: the report returns;
  - snooze a Stuck row and see it on Snoozed;
  - with that snooze active, turn the **Stuck** category off: the entry leaves the Snoozed tab
    and the Snoozed tab count drops by one. Turn Stuck on again: the entry returns with the
    same return time;
  - let it expire on its own. Launch this spec's daemon with `MISSION_SNOOZE_SWEEP_MS: "250"`
    and `MISSION_ATTENTION_SNOOZE_DELAY_MS: "3000"`, and serve the stall as
    `inbox-stuck-actions.spec.ts` does, so it persists. With the Inbox open, and with no click,
    reload or other event, the row leaves Snoozed and returns to the list, and the **To answer**
    tab count and the title-bar `to answer` count each rise by one. Phase 3 moves the title-bar
    assertion to the mark's badge;
  - snooze it again and use **Show now** to bring it back: with the stall persisting and no
    other event, the row leaves Snoozed and returns to the list, and the **To answer** tab
    count and the title-bar `to answer` count each rise by one. Show now takes the sweep's
    clear-and-broadcast path, as `request-input-remind-later.spec.ts` uses Answer now for the
    question sweep;
  - dismiss a Stuck row and see it stay gone after the same rule re-fires;
  - dismiss a second rule on the same session and see the first rule still stay gone when it
    re-fires;
  - dismiss a report and see it stay gone after a `replaces` post.
  - Follow `e2e/README.md`. No `data-testid`.
- **Gates:** `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`,
  `npm run build`, `npm run smoke` and `npm run test:e2e`.

## 8. Exit criteria

- All of the above pass.
- With the flag off, every existing spec passes unmodified.
- With the flag on, the existing inbox honours categories, snoozes and both new Dismiss rules.

## 9. Downstream handoff

**Phase 3 and Phase 4 rely on:**

- `INBOX_TITLE_BAR_FLAG_ID`;
- the `UiConfig.inbox.categories` shape;
- the `attention_snoozes` table and `GET` route;
- `AttentionInput.snoozes`;
- the `stuck:<sessionId>:rule:<kind>` and `report:<rootId>` dismissal keys;
- the semantics of the `snoozed` count;
- the sweep's `attention_dismissals_changed` broadcast when a Stuck snooze expires;
- the launch settings `MISSION_SNOOZE_SWEEP_MS` and `MISSION_ATTENTION_SNOOZE_DELAY_MS`;
- the attribution rule for hidden Stuck rows;
- `e2e/specs/inbox-rules.spec.ts`, whose title-bar count assertions Phase 3 migrates to the
  mark.

They must not change these. Phase 4 reads snoozes and categories from daemon state directly,
not over HTTP.

## 10. Cross-phase audit

- **Checked against Phase 1.** `categories` semantics are unchanged. `snoozes` is a new
  optional input, as Phase 1 anticipated. Hidden Stuck rows follow Phase 1's attribution rule.
- **Phase 3 reconciliation.** The `snoozed` figure feeds the mark's tooltip, so it is owned
  here. Phase 3 migrates `inbox-rules.spec.ts`'s title-bar assertions when it removes the
  `to answer` segment.
- **Phase 4 reconciliation.** The daemon must see the same categories and snoozes. Both are
  daemon-owned state (UI config and SQLite), so no new transport is needed. Snooze expiry
  reaches the daemon figures as this phase's sweep broadcast. Phase 4's count-stream spec uses
  this phase's launch settings.
