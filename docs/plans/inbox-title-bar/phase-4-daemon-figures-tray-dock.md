# Phase 4: Daemon figures, tray and dock

Source: `docs/plans/inbox-title-bar/plan.md` (section 9, "One fold, computed in the daemon
too"), plus `phased-plan.md`.

## 1. Outcome

The daemon computes the Inbox figures with the same shared fold the dashboard uses and
publishes them in its report counts. With `inbox-title-bar` on, the desktop app's tray title
and macOS dock badge show the number of asks owed, even with no dashboard window open. Older
daemons fall back to today's `needsYou`.

## 2. Entry criteria

Phase 2 has merged. That provides `@shared/inbox` from Phase 1, plus categories, snoozes, the
dismissal keys and the flag.

## 3. Scope

**In scope:**

- `src/server/inbox-figures.ts`.
- The `MissionReport.counts.inbox` field.
- The daemon protocol capability.
- Invalidation.
- The tray title and tooltip.
- The dock badge.
- Docs.

**Non-goals:**

- Any dashboard change. The dashboard keeps folding locally.
- Voice or headless consumers.

## 4. Repository findings

- `reportCounts` is in `src/server/report.ts:28`. `registry.reportCountsNow()` is at
  `src/server/registry.ts:1516`, and `onReportCountsInvalidated` at `:1525-1540`, which
  listens for session, task and pipeline events.
- `GET /api/report/counts` is at `src/server/routes.ts:4748`. The `REPORT_COUNTS_EVENT` SSE
  writer is at `src/server/sse.ts:56-90`. `DAEMON_PROTOCOL_CAPABILITIES` is in
  `src/shared/daemon-protocol.ts`.
- `src/main/tray-counts.ts` parses counts with Zod (`needsYou`, `working`, `idle`, `backlog`)
  and probes compatibility. `src/main/tray.ts:100-102` sets the tooltip and the title. No dock
  badge is set today.
- Daemon state the fold needs:
  - the registry: sessions, tasks, pipeline commissions and runs, ensemble summaries, resident
    runs;
  - pending reviews, from the reviews manager;
  - session control requests (`src/server/session-control-requests.ts:36`);
  - stalls (`away.stalls()`, `routes.ts:8183`);
  - reports, with read state (`src/server/reports.ts`);
  - `attention_dismissals` and `attention_snoozes` (Phase 2);
  - UI config `inbox.categories` and the Board order inputs (drawer placement, pinned
    residents, held sessions, awaitings, blocked placement).

## 5. Implementation steps

1. **`src/server/inbox-figures.ts`.** Add `computeInboxFigures(deps)`, which:
   - assembles `AttentionInput` exactly as `App.tsx` does;
   - applies the reviews filter that matches `answerableReviews` (live, non-settling
     sessions);
   - computes `stalledDrawn` with `stalledInOrder(orderSessions(placedFleet, orderInputs))`,
     without a search filter;
   - passes `categories`, `snoozes` and the dismissals map;
   - returns `inboxFigures(...)` and `boardColumnCounts(...)` (`needYou`, `working`).

   It is pure over its injected dependencies, so tests can feed fixtures.
2. **Counts field.** Extend `MissionReport.counts` with `inbox?: { asks, blocking,
   stillWorking, unreadReports }`. `reportCountsNow()` includes it when
   `featureEnabled(INBOX_TITLE_BAR_FLAG_ID)` holds, and omits it otherwise.
3. **Invalidation.** Extend `onReportCountsInvalidated` to also fire on:
   - review events;
   - session control request events;
   - stall changes;
   - report events;
   - `attention_dismissals_changed`;
   - UI config changes;
   - the flag's change;
   - **snooze expiry.** No event marks the moment a snooze ends, so a persisting stall whose
     Stuck snooze expires would otherwise leave the tray and dock on the old figure. The
     daemon arms one timer, `unref(setTimeout(...))` as the registry does elsewhere
     (`src/server/registry.ts:5814`), for the earliest future return time across active
     Stuck snoozes (`attention_snoozes.until`) and snoozed questions
     (`reviews.snoozed_until`, `src/server/db.ts:5229`). When it fires it invalidates the
     counts. It is re-armed after every recomputation, so a snooze that is added, replaced or
     shown early moves it, and with no snooze active no timer is armed. It runs in the
     daemon, so the figure updates with no dashboard window open.

   Recompute at most once per tick: memoize until the next invalidation.
4. **Capability.** Add `inbox-figures` to `DAEMON_PROTOCOL_CAPABILITIES`.
5. **Tray.**
   - In `tray-counts.ts`, extend the Zod schema with the optional `inbox` object, and record
     whether the daemon advertises `inbox-figures`.
   - In `tray.ts`, when `inbox` is present, the title shows `inbox.asks` (empty at 0) and the
     tooltip reads "6 to answer · 3 need you · 5 working". Otherwise it keeps today's
     `needsYou` behaviour.
6. **Dock.** On macOS, `app.dock.setBadge(String(asks))` when `inbox` is present and
   `asks > 0`; otherwise `""`. Clear it on quit.
7. **Docs.**
   - `docs/desktop-and-packaging.md`: the tray and dock figure, and the fallback.
   - `docs/attention-and-alerts.md`: one sentence saying the tray and dock show the badge
     figure.

## 6. Compatibility

- **Additive.** An older dashboard ignores `counts.inbox`. An older Electron main ignores it
  through its Zod `.passthrough` or strip. A newer main facing an older daemon falls back by
  capability.
- **Daemon protocol.** The capability id is append-only.
- **Database.** No migration. This phase only reads Phase 2's tables.

## 7. Tests and verification

- **Unit tests:**
  - For one fixture fleet (2 questions and 1 form on one session, a still-working question,
    a pipeline halt, a snoozed Stuck row, a dismissed report and the Pipelines category off),
    `computeInboxFigures` equals `inboxFigures(foldAttention(...))` built the way `App.tsx`
    builds its input.
  - `reportCountsNow()` omits `inbox` with the flag off.
  - Invalidation fires on a review event.
  - Under a fake clock, with a persisting stall and nothing else changing, the expiry of its
    Stuck snooze fires the invalidation and `inbox.asks` rises by one. The same holds for a
    snoozed question. The timer re-arms for the next return time, and none is armed with no
    snooze active.
  - `tray-counts` parses counts with and without `inbox`.
  - The tray title logic, through the existing tray unit seam if present; otherwise extract
    the pure title and tooltip function and test it.
- **E2E, extended `e2e/specs/inbox-title-bar.spec.ts`, or a new
  `inbox-daemon-figures.spec.ts` if Phase 3 has not merged.** With the flag on, the JSON from
  `/api/report/counts` holds `inbox.asks` equal to the dashboard's figure:
  - the mark's badge when Phase 3 is present;
  - otherwise the existing `to answer` count, which equals `asks` when every category is on.
- **Gates:** `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`,
  `npm run build` and `npm run smoke`. If tray behaviour is reachable in Electron tests, also
  run `npm run test:electron`.

## 8. Exit criteria

- All gates pass.
- With the flag on, `/api/report/counts` carries `inbox`, and the tray title and dock badge
  show `asks`.
- When a snooze expires, the figure rises without any other event.
- With the flag off, or with an older daemon, the tray is unchanged.

## 9. Downstream handoff

**Default-on promotion relies on:**

- `counts.inbox`;
- the `inbox-figures` capability;
- `computeInboxFigures` as the daemon's single assembler.

Do not add a second daemon-side fold.

## 10. Cross-phase audit

- **Checked against Phase 1.** It uses the shared `orderInputs` object and passes the same
  shape `App.tsx` passes.
- **Checked against Phase 2.** It reads categories from UI config and snoozes and dismissals
  from SQLite through their existing readers. No new route.
- **Checked against Phase 3.** There are no shared writable files. The e2e equality step
  adapts to whichever of `to answer` or the mark is on screen, so the merge order is free.
