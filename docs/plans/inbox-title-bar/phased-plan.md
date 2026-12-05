# Inbox in the title bar: phased implementation

Source plan: `docs/plans/inbox-title-bar/plan.md` (managed plan
`ea8c8c77-6b05-4331-a506-411bf1bb8f71`). Its **Recorded decisions** section is binding. That
includes the revision 1 plan review:

- **D1.** Pipeline rows count in the badge, and the Inbox contents are configurable per
  category, all on by default.
- **D2.** The inbox fold moves into shared code, and the daemon computes the figure.
- **Follow-up.** Phase the plan.

## Findings that shape the phases

| Finding | Evidence | Consequence |
| --- | --- | --- |
| The fold and the column functions are browser-only. `attention.ts` imports `format.ts` (`stateDisplay`) and `async-questions.ts`, which imports React. `fleet-order.ts` imports `pipelineSessionDisplay` from `attention.ts`. | `src/web/lib/attention.ts:1-30`; `src/web/lib/async-questions.ts:8-12`; `src/web/lib/fleet-order.ts:1-17` | The shared move must come first. The daemon (Phase 4) and the mark (Phase 3) both consume it. |
| Stuck rows depend on the Board's Stalled-section membership (`stalledDrawn`), computed with `orderSessions` over the placed fleet. | `src/web/App.tsx:3124-3135`; `src/web/lib/stalled.ts:56` | `orderSessions`, `stalledInOrder` and `inboxStalls` move in Phase 1 too, so the daemon reproduces the same Stuck set. |
| The daemon already publishes fleet counts through `reportCounts` and `REPORT_COUNTS_EVENT`, invalidated by `onReportCountsInvalidated`. The tray reads them. | `src/server/report.ts:28`; `src/server/registry.ts:1516-1540`; `src/server/sse.ts:56-90`; `src/main/tray-counts.ts` | Phase 4 extends that path rather than adding a second stream. |
| UI settings are declared through `uiField(...)` in the typed settings owners, beside `alerts.reportsInInbox`. | `src/server/session-settings-owners.ts:156-165` | Phase 2 declares `inbox.categories.<category>` the same way. |
| Dismissals are one row per unique `item_id` with an `occurrence`, and a write replaces the row for its `item_id`. A change broadcasts `attention_dismissals_changed`. | `src/server/db.ts:5803`; `src/server/attention-dismissals.ts:71-96`; `src/server/registry.ts:1947` | Phase 2 stores each permanent Stuck dismissal under its own `stuck:<sessionId>:rule:<kind>` item id, adds `attention_snoozes` beside the table and reuses the event. |
| Reports carry `root_id` for replacement chains. | `src/server/reports.ts:189`, `:633` | Report Dismiss keys on `report:<rootId>`. |
| Specs enable a preview flag through **Settings → Feature flags** (`data-anchor="feature-flags/<id>"`). | `e2e/specs/inspector-review-recovery.spec.ts:7-17` | Phases 2 and 3 enable `inbox-title-bar` the same way. |

## Sizing

The estimate is about **1,600 to 2,400 non-test lines**, added or materially changed:

| Area | Lines |
| --- | --- |
| Shared move plumbing, plus the new pure `inboxFigures` and `boardColumnCounts` | 300-450 |
| Snooze table, routes, Stuck and report rules, categories setting, Settings category | 450-650 |
| Orbit ring mark, bubbles, ask dots, `i` key, entry routing, focus | 450-700 |
| Daemon figures assembler, counts extension, capability, tray and dock | 300-500 |

This assumes moved code counts only where its imports or signatures change.

That is far above the 200-line one-shot threshold, and the work spans a cross-layer refactor,
a migration and a daemon-to-Electron contract. Four phases is the smallest set whose
boundaries each reduce risk:

- **Phase 1 alone** is a behaviour-preserving move whose review question is "nothing changed".
  Mixed into a feature, that question cannot be answered.
- **Phase 2** owns the durable state (migration, routes, setting) that both later phases
  consume. Putting it in Phase 3 would make that one PR carry a migration plus the whole title
  bar.
- **Phases 3 and 4** consume the same contracts and touch disjoint layers (dashboard versus
  daemon and Electron main), so they run concurrently.

## Phases

| Phase | File | Delivers | Direct prerequisites |
| --- | --- | --- | --- |
| 1 | `phase-1-shared-inbox-fold.md` | `@shared/inbox`: the fold, figures and column counts as browser-safe shared code; no visible change | planning session |
| 2 | `phase-2-inbox-rules-and-categories.md` | The `inbox-title-bar` flag, the Inbox categories setting, Stuck snooze and rule-scoped Dismiss, report Dismiss | Phase 1 |
| 3 | `phase-3-title-bar-inbox-mark.md` | The Orbit ring mark, column-exact bubbles, Needs you ask dots, the `i` key, entry routing and focus | Phase 2 |
| 4 | `phase-4-daemon-figures-tray-dock.md` | Daemon-computed figures in report counts, the tray title and the dock badge | Phase 2 |

```mermaid
flowchart LR
  S[planning session merge] --> P1[Phase 1: shared inbox fold]
  P1 --> P2[Phase 2: rules and categories]
  P2 --> P3[Phase 3: title-bar mark]
  P2 --> P4[Phase 4: daemon figures, tray, dock]
```

**Concurrency.** Phases 3 and 4 may run and merge in either order. Phase 3 changes `src/web/`
and `e2e/`. Phase 4 changes `src/server/`, `src/main/` and `src/shared/daemon-protocol.ts`. The
one shared file both read, `src/shared/inbox/`, is frozen by Phase 2's handoff.

**Merge order.** 1, then 2, then 3 and 4 in any order.

## Cross-phase contracts

- **`@shared/inbox`** (Phase 1) exports:
  - `foldAttention`;
  - `AttentionItem` and `AttentionInput`;
  - `INBOX_SECTION_ORDER`;
  - the dismissal-key helpers;
  - `inboxFigures(fold, options)`, returning
    `{ asks, blocking, stillWorking, unreadReports, snoozed }` with
    `blocking + stillWorking === asks`. `asks` is the `total` of the fold the caller built. Under
    the flag that is the preview fold, so `asks` follows the source plan's count contract
    (section 3): over known dismissals, it equals today's `total` except for categories that
    are off and Stuck rows set aside by a snooze or a dismissal, on any session, amber or not;
  - `orderSessions`, `fleetColumnOf` and `stalledInOrder`;
  - `boardColumnCounts(sessions, inputs)`, returning per-column session counts;
  - `InboxCategory` and `INBOX_CATEGORIES`.

  `src/web/lib/attention.ts` and `src/web/lib/fleet-order.ts` re-export these names. Later
  phases add options but never rename an export.
- **`AttentionInput.categories?: Partial<Record<InboxCategory, boolean>>`** (Phase 1). A missing
  key means on. **`AttentionInput.snoozes?`** (Phase 2) holds active Stuck snoozes.
- **Attribution** (Phase 1, extended by Phase 2): a row set aside still claims its session, so
  the `session_blocked` backstop never redraws it. Phase 1 applies the rule to rows in a
  category that is off. Phase 2 applies it to snoozed and rule-dismissed Stuck rows under the
  flag, replacing today's lapse for dismissed Stuck rows on amber sessions. Reports are the
  exception: a report never claims a session, listed or not, so turning Reports off removes
  only report rows and the unread count, never a Waiting on you row.
- **`UiConfig.inbox.categories`** (Phase 2): the setting keys are `inbox.categories.<category>`,
  and every category defaults to `true`. With `stuck` off, active Stuck snoozes leave the
  Snoozed tab and the `snoozed` figure, and their stored reminders are kept.
- **Rule-scoped Stuck dismissals** (Phase 2): item id `stuck:<sessionId>:rule:<kind>`, occurrence
  `forever`, one row per session and rule.
- **`attention_snoozes`** (Phase 2): the table, `GET`, `POST` and `DELETE
  /api/attention/snoozes`, and the `attention_dismissals_changed` broadcast.
- **Snooze expiry** (Phase 2): the daemon's snooze sweep (`ReviewManager.startSnoozeClock`)
  also clears expired Stuck snoozes and broadcasts `attention_dismissals_changed`. The browser
  refetches on it, and Phase 4 invalidates on it.
- **Snooze test seam** (Phase 2): the daemon launch settings `MISSION_SNOOZE_SWEEP_MS` and
  `MISSION_ATTENTION_SNOOZE_DELAY_MS`, set only through a spec's `daemonEnv`. Phases 2 and 4
  use them to wait out an automatic expiry.
- **`e2e/specs/inbox-rules.spec.ts`** (Phase 2): its title-bar count assertions read
  `to answer`. Phase 3 moves them to the mark's badge; its **To answer** tab assertions stay.
- **`e2e/specs/inbox-daemon-figures.spec.ts`** (Phase 4, whatever the merge order): it
  compares the daemon's `inbox.asks` with the Inbox's **To answer** tab count, which both
  Phases 3 and 4 keep, never with a title-bar control. So it needs no migration. Phase 3
  asserts the mark's total equals the same tab count, and re-runs this spec when it exists.
- **The `inbox-title-bar` flag** (Phase 2): `INBOX_TITLE_BAR_FLAG_ID`, a preview with `optIn: true`
  (since shipped as an ordinary preview without `optIn`, so Enable all turns it on).
- **`MissionReport.counts.inbox`** and the `inbox-figures` daemon capability (Phase 4). Only
  Electron main consumes them. The dashboard never reads them. `inbox.held` is true only when
  the daemon's own dismissals read fails. Two separate conditions:
  - the dashboard's count invariants (source-plan section 4) hold whenever its own fold read
    the dismissals, whatever the daemon's state. Phase 3 checks them in the browser alone;
  - the badge-to-daemon parity holds only while neither surface is held.

  A held surface promises only its held fold's total and says it is held.

## Requirement ownership

| Source-plan requirement | Phase |
| --- | --- |
| Fold, column functions and figures in shared code (D2); `inboxFigures`; `boardColumnCounts`; the attribution rule, under which a report never claims a session | 1 |
| Feature flag; Inbox categories setting and Settings category, with pipelines counting by default (D1); Reports category replacing `reportsInInbox`; Stuck Remind me later, its expiry sweep, the snooze test seam, rule-scoped Dismiss and the attribution of hidden Stuck rows; automatic expiry verified in an open Inbox; report Dismiss by root; mutes silence only notifications; turning Reports off verified to keep a Waiting on you row | 2 |
| Orbit ring mark, badges, tooltip and accessible name; `to answer`, `snoozed` and `to read` replaced; `need you` and `working` from columns; Needs you ask dots; the counted-action invariant and its tooltip; migrating `inbox-rules.spec.ts` to the mark; `i` key and focus, with its typing and overlay stand-downs verified in the browser; entry points open Inbox on the item, an Answer on its own question by review id, with one fallback per kind of open, shown the same way at full and stacked widths, with one focus target at each width, the list when nothing is selectable; both request types from sessions and residents verified to land and be answered in Inbox; dossier card kept | 3 |
| Daemon-computed figures (D2), recomputed on each fold input's change event, ensemble events included; tray title, tooltip and dock badge, with the desktop count handler tested against a stubbed dock; capability fallback; automatic expiry verified on the `/events` count stream with no dashboard window | 4 |
| ReviewModal deletion and old-segment removal | Deferred to the flag's default-on promotion, outside this phase set, as the source plan states |

## Final verification

After Phase 4 and Phase 3 have both merged, on `main`:

- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`, `npm run build`,
  `npm run smoke` and `npm run test:e2e`.
- With the flag on:
  - with neither surface held, the mark's total, read from its accessible name, equals the
    **To answer** tab count, which equals `/api/report/counts` `inbox.asks`;
  - with the dashboard held and the daemon not: with the browser's dismissals request
    failing and a question pending, the mark shows its held state without the question, while
    `/api/report/counts` counts it in `inbox.asks` with `held: false` and the tray keeps that
    figure. Only this verification, with both phases present, checks it;
  - with an Inbox open and a stall persisting, a Stuck snooze expires on its own, and the row
    and the badge come back with no click or other event;
  - with no dashboard window, the `/events` stream carries a `REPORT_COUNTS_EVENT` whose
    `inbox.asks` drops on the snooze and rises on its expiry;
  - with no Board filter and no drawer residents, `need you` equals the Needs you header pill;
  - with a Board search active, `need you` keeps the whole-fleet count;
  - with neither surface held, the tray's `inbox.asks` equals the mark's total. Parity
    compares totals, never displayed strings;
  - each surface's display rule holds on its own, at 0 and at 100 asks: the mark hides its
    amber badge at 0 and shows `99+` at 100, while the tray title and dock badge are empty at
    0 and show `100` at 100;
  - the dock badge follows the daemon's `inbox.asks` and clears when it is zero.
- With the flag off, the title bar, tray and every pre-existing spec are unchanged.
