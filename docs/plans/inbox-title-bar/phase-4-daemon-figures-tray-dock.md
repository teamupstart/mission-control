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
dismissal keys, the flag and the snooze launch settings.

## 3. Scope

**In scope:**

- `src/server/inbox-figures.ts`.
- `src/main/desktop-counts.ts`, the tray and dock count handler.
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
- The fold's ensemble decision and stuck finalization rows are built from ensemble summaries
  (`src/web/lib/attention.ts:506`, `:701`). Every change to a summary already goes out as
  `ensemble_upsert` or `ensemble_remove` (`registry.upsertEnsemble` and `removeEnsemble`,
  `src/server/registry.ts:2721-2728`). `onReportCountsInvalidated` does not listen for either,
  so today an ensemble change alone would leave the counts stream stale. Resident runs go out
  as `resident_run_upsert` and `resident_run_remove`, which it does not hear either. A session
  control request is a field of its session (`sessionControlRequest`,
  `src/shared/types.ts:746-751`), so `session_upsert` already covers it.
- `GET /api/report/counts` is at `src/server/routes.ts:4748`. The `REPORT_COUNTS_EVENT` SSE
  writer is at `src/server/sse.ts:56-90`. `DAEMON_PROTOCOL_CAPABILITIES` is in
  `src/shared/daemon-protocol.ts`.
- `src/main/tray-counts.ts` parses counts with Zod (`needsYou`, `working`, `idle`, `backlog`)
  and probes compatibility. Its `Counts` object strips unknown keys (`:13-18`), so an `inbox`
  field is dropped today. `src/main/tray.ts:100-102` sets the tooltip and the title. No dock
  badge is set today.
- `tray.ts` imports `electron`, so tests cannot load it. Its counts callback re-renders only
  when `needsYou`, `working` or `idle` changes (`src/main/tray.ts:148-152`), so a change of
  `inbox.asks` alone would never reach the tray or dock.
- `test/tray-counts.test.ts` drives `startTrayCounts` with a mocked `fetch` that streams
  `report_counts` frames, and records each delivery.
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
   - passes `categories`, `snoozes` and the dismissals map. If reading the dismissals throws,
     it folds with `foldWhileDismissalsUnknown` instead, as the browser does while held,
     and marks the result held;
   - returns `inboxFigures(...)` and `boardColumnCounts(...)` (`needYou`, `working`).

   It is pure over its injected dependencies, so tests can feed fixtures.
2. **Counts field.** Extend `MissionReport.counts` with `inbox?: { asks, blocking,
   stillWorking, unreadReports, held }`. `reportCountsNow()` includes it when
   `featureEnabled(INBOX_TITLE_BAR_FLAG_ID)` holds, and omits it otherwise. `held` is `true`
   only when the daemon's own dismissals read failed. A browser that cannot fetch its
   dismissals does not make the daemon held, so the dashboard and the desktop can differ
   while the browser is held. Parity between them is promised only while neither is held.
3. **Invalidation.** Extend `onReportCountsInvalidated` to also fire on:
   - review events (`review_upsert`, `review_remove`);
   - ensemble events (`ensemble_upsert`, `ensemble_remove`), for ensemble decisions and stuck
     finalizations;
   - resident run events (`resident_run_upsert`, `resident_run_remove`);
   - session control request events;
   - stall changes;
   - report events;
   - `attention_dismissals_changed`;
   - UI config changes;
   - the flag's change.

   Snooze expiry needs no trigger of its own. The daemon's snooze sweep emits `review_upsert`
   when it wakes a question (`src/server/reviews.ts:736-759`) and
   `attention_dismissals_changed` when it clears an expired Stuck snooze (Phase 2, step 6), and
   both are in the list above. So a row that returns from a snooze raises the figure with no
   other change and no dashboard window open.

   Recompute at most once per tick: memoize until the next invalidation.
4. **Capability.** Add `inbox-figures` to `DAEMON_PROTOCOL_CAPABILITIES`.
5. **Tray.**
   - In `tray-counts.ts`, extend the Zod schema with the optional `inbox` object, and record
     whether the daemon advertises `inbox-figures`.
   - Add `src/main/desktop-counts.ts`, with no `electron` import:
     - `desktopCountsView(counts)` returns `{ title, tooltip, dockBadge }`. When `inbox` is
       present, the title shows the full `inbox.asks`, with no `99+` cap (empty at 0), and the
       tooltip reads "6 to answer · 3 need you · 5 working". When `inbox.held` is true, the
       tooltip begins "Inbox held" and the title and dock badge still show `inbox.asks`.
       Otherwise the title and tooltip keep today's `needsYou` behaviour;
     - `applyDesktopCounts(counts, surfaces)` writes that view through injected surfaces,
       `{ setTitle, setToolTip, setDockBadge }`;
     - `countsChanged(prev, next)` compares `needsYou`, `working`, `idle`, `inbox?.asks` and
       `inbox?.held`, so the held tooltip appears and clears even when every count is the same;
     - `clearDesktopCounts(surfaces)` sets the dock badge to `""`.
   - `tray.ts` replaces its inline change check with `countsChanged`, so a change of the Inbox
     figure or of its held state alone re-renders. Each render calls `applyDesktopCounts` with
     the `Tray` methods and `app.dock?.setBadge` (absent off macOS).
6. **Dock.** `dockBadge` is `String(asks)` when `inbox` is present and `asks > 0`. It is `""`
   when `asks` is 0, when `inbox` is omitted (flag off or an older daemon) and when counts are
   unavailable (`null`). `destroyTray`, which runs on quit, calls `clearDesktopCounts`.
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
  - With a dismissals reader that throws, `computeInboxFigures` returns the held fold's
    figures (session control requests and unread reports) with `held: true`. With a working
    reader, `held` is `false`.
  - Invalidation fires on a review event.
  - Ensemble rows reach the stream. With the flag on, a counts subscriber wired as `sse.ts`
    wires it, and a fixture with no pending ensemble item, call `registry.upsertEnsemble` with
    a summary holding a pending decision, and send no session, task or pipeline event. The
    invalidation fires once, and the next `REPORT_COUNTS_EVENT` carries `inbox.asks` one higher.
    An upsert that parks a finalization raises it by one more, and `removeEnsemble` lowers it
    by the run's items.
  - With an injected `now`, a persisting stall and nothing else changing, a sweep that clears
    its expired Stuck snooze fires the invalidation through `attention_dismissals_changed`, and
    `inbox.asks` rises by one. The same holds for a snoozed question woken by `sweepSnoozed`
    through `review_upsert`.
  - `tray-counts` parses counts with and without `inbox`.
  - New `test/desktop-counts.test.ts`, the desktop consumer of the stream. Using the mocked
    `fetch` fixture from `test/tray-counts.test.ts`, wire `startTrayCounts` to
    `applyDesktopCounts` through `countsChanged`, as `tray.ts` does, with stub surfaces whose
    `setDockBadge` records each call. Then stream `report_counts` frames:
    - `inbox.asks` 3 sets the badge to `"3"`, and the tray title shows 3;
    - `inbox.asks` 0 sets the badge to `""` and leaves the tray title empty;
    - `inbox.asks` 100 sets the badge and the tray title to `100`, not `99+`;
    - a frame with no `inbox` sets the badge to `""`, and the title falls back to `needsYou`;
    - after `inbox.asks` 3, counts going unavailable (`null`) set the badge to `""`;
    - `inbox.asks` changing from 3 to 2 with `needsYou`, `working` and `idle` unchanged updates
      the badge to `"2"`;
    - a frame identical except for `inbox.held: true` re-renders, and the tooltip begins
      "Inbox held". The next frame, identical except for `held: false`, re-renders again and
      the tooltip no longer says held. The title and dock badge keep `inbox.asks` throughout;
    - stopping the stream and calling `clearDesktopCounts`, as `destroyTray` does on quit, sets
      the badge to `""`.
  - `desktopCountsView` on its own, for the tooltip text, the held tooltip and the `needsYou`
    fallback, and for the display rule from `asks`: 0 gives an empty title and dock badge, 3
    gives `3`, and 100 gives `100`.
- **E2E, new `e2e/specs/inbox-daemon-figures.spec.ts`, owned by this phase whatever the
  merge order.** Launch the daemon with Phase 2's settings, `MISSION_SNOOZE_SWEEP_MS: "250"`
  and `MISSION_ATTENTION_SNOOZE_DELAY_MS: "3000"`, and enable the flag.
  - **Count stream, no dashboard window.** Raise a real non-idle stall from the daemon's
    detector. Lower its rule's threshold to the floor through `PUT /api/away` and wait it out,
    as `inbox-stuck.spec.ts` does with `stallUnfinishedMinutes`. Then subscribe to the
    daemon's `/events` stream with `eventsource`, as the tray does and as
    `desktop-voice-tray.spec.ts` reads it, and record each `REPORT_COUNTS_EVENT`. Snooze the
    Stuck row through `POST /api/attention/snoozes`. An event arrives whose `inbox.asks` is one
    lower. Then, with no other request or event from the spec, an event arrives after the
    automatic expiry whose `inbox.asks` is one higher again. No page is open during this step.
  - **Dashboard agreement.** Open the dashboard and the Inbox. The **To answer** tab count
    equals `inbox.asks` from `/api/report/counts`, with the dashboard's dismissals readable
    and `held` false. Both Phases 3 and 4 keep that tab, so the spec holds in either merge
    order. Phase 3 ties the mark's total, from its accessible name, to the same tab count, and
    checks the held dashboard. The phased plan's final verification checks it against the live
    daemon once both phases are present. These compare totals: above 99 the mark
    shows `99+` while the tray and dock show the full number.
- **Gates:** `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`,
  `npm run build`, `npm run smoke` and `npm run test:e2e`. If tray behaviour is reachable in
  Electron tests, also run `npm run test:electron`.

## 8. Exit criteria

- All gates pass.
- With the flag on, `/api/report/counts` carries `inbox`, and the tray title and dock badge
  show `asks`. The desktop count handler test proves the dock badge is set from a streamed
  count and cleared at zero, without `inbox` and when counts are unavailable.
- When a snooze expires, the figure rises without any other event, and the `/events` stream
  carries it with no dashboard window open.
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
  from SQLite through their existing readers. No new route. Snooze expiry reaches it through
  the broadcast of Phase 2's sweep.
- **Checked against Phase 3.** There are no shared writable files. This phase's spec compares
  the daemon figure with the **To answer** tab, which neither phase removes, so it needs no
  migration and the merge order is free. Phase 3 re-runs it when this phase merged first.
