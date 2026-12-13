# Inbox: one title-bar entry for everything waiting on you

Status: revision 25. It records the decisions from two grilling rounds, a design selection and
the revision 1 plan review, and was approved as revision 2. Revisions 3 to 25 correct gaps that
reviews found, without changing any decision:

- The `need you` bubble counts the whole fleet, so its tests no longer expect it to equal a
  filtered Board header (sections 4 and Tests).
- A permanent Stuck dismissal is stored per session **and** rule, so dismissing a second rule
  cannot overwrite the first (section 6).
- A snooze's expiry is an event. The daemon's existing snooze sweep also clears expired Stuck
  snoozes and broadcasts, so the Inbox list, the badge, the tray and the dock all show a
  returning row with no other change and no dashboard window open (sections 6 and 9).
- The amber badge is checked against the Needs you sessions that hold a counted action, so a
  snoozed or dismissed item is never described as a category exclusion, and a report never
  counts as an action (section 4).
- One attribution rule: a row the operator set aside (filtered out, snoozed or dismissed)
  still claims its session, so the Waiting-on-you backstop never puts it back in the badge.
  Automatic expiry is verified end to end, in an open Inbox and on the daemon's count stream,
  and the daemon-figures spec holds in either phase merge order (sections 4, 6, 9 and Tests).
- One count contract: under the flag, `asks` is the total of the preview fold, and its one
  difference from today's `total` is named and tested. Turning Stuck off also hides its
  snoozed entries from the Snoozed tab and count, keeping their reminders. The dock badge is
  verified at the desktop count handler, not only on the daemon's stream (sections 3, 3a, 9
  and Tests).
- The parity rule covers every Stuck row the preview sets aside, on any session, amber or
  not, and the daemon's count stream names the ensemble events that refresh it (sections 3, 9
  and Tests).
- An Answer control opens Inbox on its own question, chosen by review id, not on the session's
  first one. Both request types, from a session and from a resident, are verified to land in
  Inbox and to be answered there one at a time (sections 5 and Tests).
- One selection rule per kind of open: a session-targeted open falls back to the session's
  first pending item, then the top, with no priority for an open report; a notification or
  an untargeted open keeps today's report-first order. The `i` key's typing and overlay
  stand-downs are verified in the browser (sections 5, 8 and Tests).
- The Inbox has one layout, which stacks below about 800 px, and one selection that both
  widths show, so the fallback holds at every width. A narrow-width browser case checks the
  top-row fallback (sections 5, 8 and Tests).
- One focus target on open at each width: under the flag, the selected list row at full
  width and the pane when it fills a narrow Inbox. No question heading takes focus under the
  flag; that is today's behaviour, kept only with the flag off (sections 5, 8 and Tests).
- An Inbox with nothing to select puts focus on its list, which shows the empty message, at
  every width. Reports never claim a session, so turning the Reports category off never
  removes a Waiting on you row (sections 3a, 4, 8 and Tests).
- An open report gets no priority in a session-targeted open, but is still selected when it
  is the top row. The Reports browser case starts from a session that only the Waiting on you
  fallback claims (sections 5 and Tests).
- Each badge follows its own count. Zero asks hides only the amber badge and leaves the ring
  on its track; the neutral badge still shows while reports are unread (sections 2 and Tests).
- While dismissals cannot be read, only the ring changes, to a dashed track. Both badges keep
  following their counts from the held fold, as today's segments do (sections 2 and Tests).
- While a surface is held, it promises only what the held fold counts. The count invariants,
  the `need you` causes and the badge-to-daemon parity apply to a fold over known
  dismissals. The daemon publishes its own held flag, and each surface says when it is held
  (sections 2, 4, 9 and Tests).
- Parity compares action totals, never displayed strings. The mark's total is read from its
  accessible name. Each surface's display rule is tested on its own, at zero and above 99,
  where the mark shows `99+` and the tray and dock show the full number (sections 2, 9 and
  Tests).
- A session-targeted open, `i` in a conversation included, selects the session's first
  pending item of any kind, as recorded, not only its first question. A session whose only
  ask is a control request listed below another session's row is verified (sections 5, 8 and
  Tests).
- Parity with today's `total` holds only over known dismissals (sections 3 and Tests).
- An action category off lowers the amber count by the actions it removed; Reports off lowers
  only the unread count (sections 3a and Tests).

This task delivers the plan and its phases only. No product code changes here.
`phased-plan.md` splits the implementation into four phases.

## Goal

The operator should have one place to go for everything waiting on them, and should be able
to reach it at once:

- A distinctive **Inbox** mark in the title bar, with a badge counting the asks you owe.
- Clicking the mark, or pressing **`i`**, opens the experience the topbar's `to answer`
  figure opens today: the attention inbox's split view.
- Every `request_input` and `request_plan_decisions` from a session or a resident lands there
  and is answered there.
- Action counts (asks) and session counts (`need you`, `working`) stay separate figures.
  Session counts agree exactly with the Board's columns.

## Recorded decisions

The operator gave every answer below in this planning session. Nothing here is a default
chosen by the plan.

### Round 1: entry, badge, bubbles, enablement, keys

| Question | Operator's answer |
| --- | --- |
| Does Inbox replace Needs you? | The Inbox mark replaces the `to answer`, `snoozed` and `to read` segments. `need you` stays, as a pure session count. |
| What does one badge unit count? | One per pending ask: each question, each plan-decisions form, each other inbox row. Dismissed and snoozed asks are not counted. |
| Which items count in the badge, beyond `request_input` and `request_plan_decisions`? | `request_review` diff and plan reviews, session control requests, parked menus (TUI and permission prompts), ensemble decisions and stuck finalizations, Stuck sessions, and the Waiting-on-you backstop. **Not** pipeline lifecycle or halts, reports, or snoozed questions. *(Pipeline exclusion superseded by D1.)* |
| Operator's notes on that answer | Stuck rows must offer **Remind me later** for a period, during which they do not return, and a **Dismiss** after which they do not return. **All reports** show in the inbox. A report dismissed while unread never comes back. |
| Should the status bubbles reflect exact Board-column counts? | Yes. They are derived from the Board's own column assignment over the whole fleet, ignoring Board filters and including residents placed in the drawer. |
| How is the feature enabled? | A preview feature flag, off by default. When it is on, the Inbox mark, its badge and `i` replace the old segments. |
| Default key | Bare `i` opens or toggles Inbox. `e` keeps its contextual behaviour. Both are rebindable. |
| `i` inside a conversation | Opens Inbox focused on that session's first pending item, falling back to the top, as `e` does today. |
| Per-session entry points (board card flag, Residents drawer ask row, the conversation's Answer button) | All open Inbox focused on that item. ReviewModal is retired once the flag reaches default-on. |
| Asks from exited or settling sessions | Stay excluded. The daemon orphans and closes them. |
| Zero state | The mark is always visible, with no badge. |

### Round 2: snooze, dismiss, reports, indicators

| Question | Operator's answer |
| --- | --- |
| Stuck **Remind me later** durations | The shared snooze picker questions already use: 15 minutes, 1 hour, 2 hours, 4 hours, 1 day. |
| A snoozed Stuck row whose session stalls on a different rule | Comes back early. |
| What a Stuck **Dismiss** silences permanently | This session with this stuck rule. A different rule on the same session can still surface. |
| What a report's new **Dismiss** does | Hides the report and leaves it unread. A later `replaces` update of the same report stays hidden too. A new, separate report still appears. |
| "ALL reports show in the inbox" | Under the flag, reports are always listed. The **Agent reports are listed in the inbox** setting is ignored, and per-agent report mutes silence only notifications. *(Listing superseded by D1: the Reports category, default on. Mutes still silence only notifications.)* |
| What the mark shows besides the action badge | A second, neutral count of unread reports beside the amber action badge. |
| Which session bubbles the title bar shows | The same two as today, `need you` and `working`, now exact to the columns. |
| Pipeline lifecycle and halts | Still listed, under **Opens elsewhere** and on the **All** tab, but excluded from the badge and from the **To answer** tab count. *(Superseded by D1: pipeline rows count.)* |
| Ensemble dossier inline card | Kept. The same ask is also in Inbox, and answering in either place settles both. |
| Desktop tray and dock | Show the Inbox badge figure while the flag is on. |

### Design selection

| Question | Operator's answer |
| --- | --- |
| Which title-bar design | **E: Orbit ring.** A round Inbox mark at the far right of the title bar, with a two-tone ring (stopped versus still-working asks), the amber total and a neutral unread-reports count. The Needs you column header shows one dot per ask. |

The five candidate mockups were reviewed from `docs/mockups/inbox-title-bar/` in the planning
checkout. That directory is uncommitted, so section 2 specifies the chosen design completely
in prose, and implementation does not depend on the mockup file.

### Plan review (revision 1)

| Question | Operator's answer |
| --- | --- |
| D1: a session in Needs you only because of a pipeline problem | Verbatim: "add pipeline rows to the inbox then, can let what goes into the inbox be configurable behind settings, with everything defaulted on." |
| D2: how the tray and dock get the badge figure | Move the inbox fold into shared code and compute the figure in the daemon. |
| After this plan | Create a phased implementation plan. |

**How this plan reads D1.** Pipeline lifecycle and pipeline halt rows count in the amber badge
like every other owed row. Every inbox category except agents' questions becomes an operator
setting, **Inbox categories**, and every category defaults on. Turning a category off removes
its rows from the Inbox list **and** from its figure (the badge, or the neutral count for
reports), without resolving anything. Agents' questions (`request_input`,
`request_plan_decisions`, `request_review`) are not configurable, because routing them into
Inbox is this feature's requirement. Section 3 has the details.

**What D1 supersedes.** Three earlier answers are overridden:

- Round 1 and round 2 excluded pipeline rows from the badge. They now count by default.
- Round 2 said reports are always listed and the old **Agent reports are listed in the inbox**
  setting is ignored. Reports are now listed by default, and the **Reports** category replaces
  that setting.
- The badge's other contents from round 1 stand. They are now the default-on state of their
  categories.

## What exists today

| Area | Today | Evidence |
| --- | --- | --- |
| Inbox model | No server table. The browser folds every source into `AttentionItem`s with `foldAttention`, which returns `{items, total, toRead}`. `total` is N per session holding N questions, plus 1 per other row. Section order is `INBOX_SECTION_ORDER`. | `src/web/lib/attention.ts:71-215`, `:493`; `src/web/App.tsx:3328` |
| Question sources | `reviews` rows of kind `input`, `plan-decisions`, `plan` and `diff`, filed by `request_input`, `request_plan_decisions`, `request_review`, `report_product_issue` confirmations, resident instruction proposals and workflow command cards. Residents and sessions share this store, keyed by session id. | `src/mcp/server.ts:533`, `:619`, `:1120`, `:1395`; `src/server/residents/instruction-changes.ts:203`; `src/server/workflows/mcp.ts:160`; `src/server/db.ts:599` |
| What is folded | Only reviews whose session is live (`answerableReviews`). Settling sessions are dropped. | `src/web/App.tsx:3279-3282`; `src/web/lib/attention.ts:531` |
| Other inbox rows | Session control requests (in memory), parked menus, ensemble decisions, parked finalizations, pipeline lifecycle and halts, Stuck (daemon stalls), the Waiting-on-you backstop, and reports. | `src/server/session-control-requests.ts:36`; `src/web/lib/attention.ts:683-704`; `src/server/report-routes.ts:77` |
| Answering outside the inbox | The per-session `ReviewModal`, opened from a card flag, the Residents drawer ask row and the conversation's Answer button. The ensemble dossier also renders an answerable `ReviewCard` inline. | `src/web/App.tsx:5945`, `:2519`; `src/web/components/ConsoleDetail.tsx:1009`; `src/web/ensembles/EnsembleMembers.tsx:377` |
| Title bar | `FleetPulse` holds `sessions`, `need you` (sessions, not clickable, can be hidden), `working`, `to answer` (actions, opens the inbox), `snoozed` and `to read` (both open the inbox), `did not start` and lost tasks. | `src/web/components/Topbar.tsx:436-571`; `src/shared/topbar-items-settings.ts:94` |
| Bubble arithmetic | `summarize()` uses `stateDisplay(s).tone` over every session and leaves frozen sessions out of `working`. | `src/web/App.tsx:6170-6180` |
| Board columns | `orderSessions` tones sessions with `pipelineSessionDisplay`, then `fleetColumns` and `fleetColumnOf` place them, with the Blocked placement rule `sitsOnBlocker`. The Board is fed filtered `fleet.sessions` with drawer residents removed. | `src/web/lib/fleet-order.ts:298`, `:350-399`; `src/web/App.tsx:3087-3112` |
| Bubble and column divergences | (a) Pipeline-commission attention is in the column, not the bubble. (b) Filters and drawer residents change the columns, not the bubble. (c) Frozen sessions sit in Working but are not counted. (d) Blocked sessions in the Needs you lane are not counted. | as above |
| Keys | `ACTIONS` registry, one window keydown handler, and the typing guard `isTypingTarget`. `e` is `review`, "Open attention inbox". **`i` and `shift+i` are unbound.** Electron's DevTools uses Alt+Cmd+I, which does not collide. `j`/`k` step the inbox list. | `src/shared/keyboard-settings.ts:67`, `:188-193`; `src/web/App.tsx:4206-4954`, `:4607-4614`; `src/web/lib/keybindings.ts:78`; `src/main/menu-template.ts:158`; `src/web/components/InboxSplitView.tsx:278-283` |
| Focus | `Overlay` records the opener and refocuses it on unmount. Only the topmost overlay handles Escape. | `src/web/components/Overlay.tsx:332-356` |
| Dismissals | `attention_dismissals(item_id UNIQUE, occurrence, dismissed_at)`. A Stuck row's key is `stuck:<sessionId>`, with an occurrence of rule kind plus fingerprint. | `src/server/db.ts:5803`; `src/web/lib/attention.ts:348-415` |
| Snooze | Questions use `REVIEW_SNOOZE_DELAYS` (15m, 1h, 2h, 4h, 1d), stored on the review by `/api/reviews/:id/snooze`. | `src/shared/review-snooze.ts:18`; `src/server/routes.ts:6487` |
| Reports | `reportsInInbox` (an alert setting) and per-agent mutes remove reports from the list and from `to read`. Reports have **Mark read**, no Dismiss. | `src/shared/protocol.ts:4672-4887`; `src/web/App.tsx:3334-3365`; `docs/attention-and-alerts.md` |
| Fold dependencies | `foldAttention` lives in `src/web/` and imports `stateDisplay` (`src/web/lib/format.ts`), `stoppedOnQuestions` and `asQuestionAgent` (`src/web/lib/async-questions.ts`, which also imports React), and `ObservedStall` (`src/web/lib/stalls.ts`, a React hook module). `inboxStalls` (`src/web/lib/stalled.ts`) depends on which sessions the Board draws in Idle's Stalled section. `fleet-order.ts` imports `pipelineSessionDisplay` from `attention.ts`. | `src/web/lib/attention.ts:1-30`; `src/web/App.tsx:3124`, `:3328-3365`; `src/web/lib/fleet-order.ts:1-17` |
| Tray | Electron's tray title shows the daemon's `needsYou` session count from `/api/report/counts` and `REPORT_COUNTS_EVENT`. | `src/main/tray.ts:100-102`; `src/main/tray-counts.ts` |

## Design

### 1. Feature flag

Add the preview flag `inbox-title-bar` ("Inbox in the title bar") to `FEATURE_FLAGS` in
`src/shared/feature-flag-registry.ts`. Its stage is `preview` with `optIn: true`, so it stays
off until the operator turns it on, even with Enable all. (Since shipped as an ordinary preview
without `optIn`, so Enable all and Alpha updates turn it on; see
[Feature flags](../../feature-flags.md#shipped-flags).) Web gates use `useFeatureFlag`;
daemon gates use `featureEnabled`.

**Flag off:** nothing changes, and every existing spec keeps passing unmodified.

**Flag on:**

- The Inbox mark replaces the `to answer`, `snoozed` and `to read` segments.
- `i` is bound.
- The per-session entry points route to Inbox.
- The report and Stuck rules below apply.
- The tray shows the badge figure.
- The **Inbox categories** setting (section 3a) is shown and applies.

The shared-module move in section 9 is a refactor with no visible change, so it lands
regardless of the flag. With the flag off, the browser calls the moved function exactly as it
calls today's.

Retirement follows `docs/feature-flags.md`: preview, then default-on (when ReviewModal is
deleted and the old segments are removed), then retired.

### 2. The title-bar Inbox mark (design E: Orbit ring)

**Placement.** The mark is the last control in the title bar, after the tools group (gear and
alerts), so it anchors the bar's right edge. It sits outside `FleetPulse`, which now holds only
`sessions`, `need you`, `working`, `did not start` and lost tasks.

**The mark.** It is a 30 px round button:

- **Glyph.** An inbox-tray glyph in the foreground colour at the centre.
- **Ring.** The glyph sits inside a 3 px ring on the `--border` track. The ring is split into
  two arcs, starting at 12 o'clock and running clockwise:
  - **Amber (`--attention`):** asks that are *blocking*. That is every counted row except a
    question filed with Ask without stopping whose agent is still working.
  - **Blue (`--working`):** questions whose agent is still working past them. A question row
    counts here exactly when `questionWait(review, session) === "working"` (today in
    `src/web/lib/async-questions.ts`, moving to the shared inbox module in section 9). That is the same rule that labels the inbox card
    "Still working" rather than "Stopped". Every other counted row is blocking, plan forms
    included.
  - The arc lengths are proportional to the two counts, and together the arcs fill the ring.
- **Amber badge.** An 18 px pill overlapping the ring's top-right edge. It holds the action
  total from section 3, and `99+` above 99. The accessible name always gives the full total.
- **Neutral badge.** A smaller grey pill overlapping the bottom-right edge. It holds the
  unread reports count.
- **Zero state.** Each badge follows its own count. With zero asks the ring is all track and
  the amber badge is hidden. The neutral badge follows the unread-reports count alone, so
  zero asks with two unread reports draws an all-track ring and a neutral `2`. Only when both
  counts are zero are there no badges. The mark stays drawn in every state. This reads the
  round 1 zero-state answer (no badge) with round 2's separate unread-reports count.
- **Narrow ladder.** The mark is never compacted or hidden. The ring and both badges stay at
  every width, because the words they would shed live in the tooltip.

**Tooltip and accessible name.**

- The tooltip names the key and decodes the ring, for example: "Inbox (i) - 6 to answer: 4
  where the agent has stopped, 2 where it is still working · 2 unread reports · 1 snoozed".
- The ring is `aria-hidden`. Its meaning is carried by the button's accessible name, for
  example "Inbox, 6 to answer, 4 blocking, 2 still working, 2 unread reports".
- The ring's colours are never the only signal.

**Needs you column header.** Beside the session pill, the header draws one 6 px dot per ask
held by the column's sessions: amber for blocking, blue for still working. It is always the
same split as the ring, restricted to that column.

- Above 8 asks, the first 8 dots are drawn, then `+n`.
- The dots are `aria-hidden`. The header's accessible text adds "6 asks".
- Sessions stay a number and asks stay marks, so the two units never share a figure.

**In every case:**

- The mark is a real `<button>` wrapped in `<Tooltip>`, as `test/tooltip-coverage.test.ts`
  requires.
- **Inbox unavailable.** While dismissals cannot be read, the ring draws a dashed amber
  track in place of its arcs, and the tooltip and accessible name say the inbox is held.
  Today this is the `inbox unavailable` segment. Unavailability changes only the ring: the
  badges keep the zero-state rule above, applied to the held fold
  (`foldWhileDismissalsUnknown`, `src/web/lib/attention.ts:770`). That fold still lists
  session control requests and reports, as today's `to answer` and `to read` segments show
  them while the inbox is held. So the amber badge shows the held control requests when
  there are any, the neutral badge shows unread reports when there are any, and a held
  Inbox with neither shows no badge.
- **What a held mark promises.** The held fold counts only session control requests, so a
  held `asks` can be lower than the questions and other asks that are really pending. While
  held, the mark promises only that its total equals the held fold's. Section 4's
  invariants and named causes, and section 9's parity with the daemon, apply only to a fold
  over known dismissals. The `need you` tooltip names the hold instead of per-session causes,
  for example "Your Inbox is held until your dismissals can be read, so its asks are not
  counted yet". The browser keeps retrying the read, as today, and the mark returns to the
  full rule on the first success.
- **Topbar items.** The mark is not hideable, the same as `to answer` today. It is not a page
  segment, so `PAGE_SEGMENTS` and the `library.spec.ts` segment count do not change.
  `topbar-one-row.spec.ts` must still pass at the pinned width with the mark in place. The
  mark adds about 34 px, and the removed segments free more than that.

### 3. What the figures count

A new pure function, `inboxFigures(fold, options)` in the shared inbox module (section 9), is the single source
for the badge, the ring split, the Needs you header dots, the neutral count, the Inbox tab
counts and the tray. It returns `{ asks, blocking, stillWorking, unreadReports, snoozed }`, where
`blocking + stillWorking === asks`.

This table is the default state, with every category on.

| Inbox row | Listed | Amber badge | Neutral count |
| --- | --- | --- | --- |
| Question (`input`), including `request_input` from any session or resident | yes | 1 each | |
| Plan-decisions form | yes | 1 per form, not per decision | |
| `request_review` diff or plan review | yes | 1 each | |
| Session control request | yes | 1 | |
| Parked on a menu | yes | 1 | |
| Ensemble decision, stuck finalization | yes | 1 | |
| Stuck | yes, unless snoozed or dismissed | 1 | |
| Waiting on you (backstop) | yes | 1 | |
| Pipeline lifecycle, pipeline halt | yes (Opens elsewhere) | 1 each | |
| Report, unread and not dismissed | yes | 0 | 1 each |
| Snoozed question or snoozed Stuck row | Snoozed tab only | 0 | 0 |

A session holding two questions and a plan form is one card in Needs you, adds 1 to
`need you`, and adds 3 to the badge.

**The count contract,** over known dismissals. Under the flag, `asks` is the `total` of the
preview fold: one per counted row, after the Inbox categories, the snoozes, the dismissals and
the attribution rule (section 4) are applied. The badge, the ring, the Needs you dots, the
**To answer** tab count and the daemon's `inbox.asks` all read this one figure. It differs
from today's `total` in two named ways, and in no other:

- A category that is off contributes nothing to any figure or tab.
- A Stuck row set aside by a snooze or a dismissal adds 0, on any session, whatever its tone.
  Today's `total` can count 1 for the same row:
  - as the Stuck row itself, on any session, when today's fold does not hide it. That is every
    snoozed Stuck row, because today has no Stuck snooze, and every Stuck row hidden by a
    rule-scoped dismissal that today's kind-plus-fingerprint check does not match (section 6);
  - as a Waiting on you row, when a dismissed Stuck row sits on an amber session (section 4).

So with every category on and no Stuck row snoozed or dismissed on any session, amber or not,
`asks` equals today's `total`, pipeline rows included. With the flag off, today's `total` and
its lapse are unchanged. A held fold promises no parity: one pending question with no control
request gives a held `asks` of 0, against 1 over known dismissals (section 2).

### 3a. Inbox categories setting

The operator chooses which kinds of row go into Inbox. The rules:

- **Stored** as `UiConfig.inbox.categories`, a record from category to boolean. Every key
  defaults to `true`, and the schema fills a missing key with `true`. It is declared in
  `src/shared/protocol.ts` beside `UI_CONFIG_DEFAULTS`.
- **The categories:**
  - `sessionControl`: session control requests.
  - `parkedMenus`: TUI and permission menus.
  - `ensembleGates`: ensemble decisions and stuck finalizations.
  - `pipelines`: pipeline lifecycle and pipeline halts.
  - `stuck`: Stuck rows.
  - `waitingOnYou`: the backstop.
  - `reports`: agent reports.
- **Not a category.** Agents' questions (`request_input`, `request_plan_decisions` and
  `request_review` rows) are always in Inbox.
- **What off means.** The category's rows leave the list, every tab and every figure. Nothing
  is resolved, dismissed or marked read. Alerts are unaffected: they stay with Alerts and Away
  mode.
  - For **Stuck**, that includes its snoozed entries. They leave the Snoozed tab and its count
    and the `snoozed` figure, while their reminders stay stored in `attention_snoozes`,
    unchanged. Turning Stuck back on before a reminder's time shows the entry on Snoozed again
    with the same return time. A reminder whose time passes while Stuck is off is cleared by the
    sweep as usual, and a persisting stall shows again once Stuck is on.
  - For an action category, such as **Pipelines**, the amber count drops by the number of
    counted actions it removed, and the unread count is unchanged.
  - For **Reports**, only the report rows and the unread-reports count go. Reports never claim
    a session (section 4), so an amber session with no row besides its reports keeps its
    Waiting on you row and its action.
- **Where it appears.** A new Settings category, **Inbox** (`id: "inbox"` in
  `src/shared/settings-registry.ts`, group `sessions`, listed beside **Reports**). It shows one
  checkbox per category, headed **Inbox categories**. Each control has an entry in
  `src/shared/settings-controls.ts` with a `data-anchor`. The category is listed only while the
  flag is on.
- **Onboarding.** It follows the setting contract in `CONTRIBUTING.md#onboard-a-setting`:
  - a stable public key, `inbox.categories.<category>`;
  - read and write through the UI config owner;
  - the ordinary operator access policy;
  - an entry in `docs/session-settings-inventory.md`, which makes it reachable by
    `mission_settings` find, get and set.
- **Reports.** The **Reports** category replaces `alerts.reportsInInbox` while the flag is on.
  That old setting is the "Agent reports are listed in the inbox" switch in the title bar's
  alerts menu (`src/web/components/AlertBar.tsx:95`).
  - The first time the flag is turned on, the category is seeded from the old setting, so an
    operator who had turned reports off keeps them off.
  - After that, the alerts menu hides the old switch and links to **Settings → Inbox**.
  - At retirement, the old field is removed with its migration.
- **The daemon reads the same setting** when it computes the figures (section 9), so the tray
  agrees with the window.

### 4. Session bubbles that match the Board

Today the bubbles and the Board use different functions. Under the flag, one function
computes both:

- Add `boardColumnCounts(sessions, orderInputs)` to the shared inbox module (section 9). It
  runs `orderSessions`, which tones each session with `pipelineSessionDisplay` and places it
  with `fleetColumnOf`, the same functions the Board uses.
- It runs over **every** session: unfiltered, with drawer residents included.
- `need you` is the Needs you column's own sessions over that whole fleet. `working` is the
  Working column, frozen sessions included.
- **Bubble and header.** The bubble equals the Needs you header's session pill only when no
  Board filter is active and no resident is placed in the drawer, because only then does the
  Board draw the whole fleet. With a filter active, or a Needs you resident in the drawer, the
  bubble keeps the whole-fleet count and can exceed the header. That is the operator's round 1
  decision, not a mismatch.
- Blocked sessions drawn as the Needs you column's lane are **not** counted in `need you`.
  The header already shows them as a separate pill (`board-col-strip-blocked`), and the
  bubble matches the header's primary number.
- `summarize()` stays only for the flag-off path.
- The tooltip says what is counted, for example "3 sessions in Needs you across the whole
  fleet". When a Board filter is active it adds "(the Board is filtered)".

This settles the four divergences:

- (a) Pipeline-commission attention now counts.
- (b) Filters and drawer residents are explicitly ignored.
- (c) Frozen sessions count as working.
- (d) A lane is not its column.

**Invariant.** Today `attention-pill-invariant.test.ts` asserts `total >= need you`. Under the
flag there is one rule, stated in counted amber actions. A counted action is a row the amber
badge counts (section 3), so never a report, a snoozed item, a dismissed item or a row in a
category that is off.

- **The rule.** `asks >=` the number of Needs you sessions holding at least one counted
  action. It holds in every configuration, and the test asserts it across categories on and
  off, snoozed and dismissed items, and unread reports.
- **A stronger guarantee, stated separately.** With every category on, and no snoozed or
  dismissed item on a Needs you session, every Needs you session holds a counted action:
  pipeline-commission sessions hold a pipeline row, and the `session_blocked` backstop claims
  every other amber session that no row claims. Reports never claim a session. So in that
  configuration `asks >= need you`, and the test keeps today's assertion there and adds the
  pipeline-commission case.
- **Attribution: a row set aside still claims its session.** The Waiting-on-you backstop
  (`session_blocked`) draws an amber session that no row claims. A row the operator set aside
  still claims its session, so the backstop never redraws it under a new name and adds the
  action back. The rule covers every way a row is set aside: its category is off, it is
  snoozed, or it is dismissed. Reports are the exception: listed or not, a report never claims
  a session, so turning Reports off leaves an amber session's Waiting on you row in place.
  Dismissed questions already work this way
  (`src/web/lib/attention.ts:527-536`). Under the flag, a snoozed Stuck row and a Stuck row
  dismissed for its rule follow it as well. That replaces, under the flag only, today's lapse,
  where a dismissed Stuck row on an amber session stops claiming it and the backstop draws
  "Waiting on you" instead (`src/web/lib/attention.ts:665-670`). The lapse exists for an
  amber state that arrives after the dismissal. Under the flag, such a state that has its own
  row (a question, a parked menu, a control request) is claimed and counted by that row. One
  without a row of its own shows as a session with only a dismissed or snoozed item, named in
  the tooltip below. So a Needs you session whose only action is a Stuck row loses one action
  when that row is snoozed or dismissed. It regains one when the snooze expires while the
  stall persists.
- **The gap, named by its cause.** A Needs you session can hold no counted action for three
  reasons: its only row is in a category that is off, its only item is snoozed, or its only
  item was dismissed. Such a session adds 1 to `need you` and 0 to the badge. The `need you`
  tooltip counts each cause in its own words, for example "1 is waiting on a pipeline, which
  your Inbox categories leave out" or "1 has only a snoozed item". A report is never named as a
  cause, because it is never an action and never places a session in Needs you.
- **While the Inbox is held.** Both rules above are stated over a fold that read the
  dismissals. While they cannot be read (section 2), `asks` is the held fold's total, the
  session control requests, and neither inequality is promised. A Needs you session with a
  pending question can then add 1 to `need you` and 0 to `asks`. The `need you` tooltip names
  the hold as the one cause, in place of the per-session causes above. The test asserts the
  held case separately: `asks` equals the listed control requests and the tooltip names the
  hold.

### 5. Every ask routes into Inbox

The store already unifies residents and sessions. What changes is where answering happens:

- **Entry points.** The board card's ask flag, the Residents drawer's ask row
  (`openResidentReview`) and the conversation's `AskedQuestionCard` Answer button
  (`onOpenReviews`) call `openInbox({focusItem})` instead of opening `ReviewModal`.
- **Which row opens.** The Inbox list already draws one row per question, not one per session:
  `inboxSplitEntries` expands a session's questions into rows keyed `review:<reviewId>`,
  numbered "1 of 2" and so on (`src/web/lib/inbox-split.ts:123-138`). The card flag and the
  drawer ask row stand for the session, so they open its first pending item. The conversation's
  Answer belongs to one question, so it passes that review's id, and the row keyed
  `review:<reviewId>` is selected.
- **The fallback, by kind of open.** Under the flag there are two orders, and every open uses
  exactly one:
  - **Session-targeted** (`i` in a conversation, the card flag, the drawer ask row, the
    conversation's Answer): the row keyed `review:<reviewId>` when an Answer passed one and it
    is still listed, then the session's first pending item, then the top row. A report open on
    screen gets no priority of its own, so an Answer whose question was answered meanwhile, on
    a session with nothing else pending, lands on the top row, as the round 1 decision for `i`
    states. When the open report is itself the top row, for example the only row listed, the
    top-row rung selects it like any other row.
  - **The session's first pending item** is its first listed row that holds an action, of any
    kind: a question, a session control request, a parked menu, a Waiting on you or a Stuck
    row, matched by the row item's `session.id`. A report or a snoozed row never is one.
  - **Report-driven or untargeted** (a notification, the mark, `i` with no conversation open,
    `e`, and every open with the flag off): today's order, unchanged. A notification's pinned
    report, then the report already open on screen, then the top. `e` keeps today's order
    in full, including its focused session's first question before the open report.
- **One selection at every width.** The Inbox has one layout, the split view. Below about
  800 px it stacks: the selected entry's pane fills the Inbox, with a back button to the
  list. Both widths show the one selection the order above chooses, and the selected
  question is the one that selection names, so neither width can show a different ask or
  skip the fallback. Where focus lands on open is section 8's rule.
- **Kept as is.** The ensemble dossier keeps its inline `ReviewCard`. Answering it resolves
  the same `reviews` row, so the Inbox row leaves through the existing event.
- **Retirement.** `ReviewModal` is deleted when the flag reaches default-on. Until then it
  remains the flag-off path.
- **Still excluded.** Asks from exited or settling sessions stay out of Inbox, unchanged.
- **Workflow command cards and resident instruction proposals** are `reviews` rows already.
  They are counted and answered like any question.

### 6. Stuck: Remind me later and a permanent Dismiss

The daemon records both rules, so they hold across windows and restarts:

- **Remind me later.** It uses the shared `REVIEW_SNOOZE_DELAYS` picker. The daemon stores
  `{itemId: "stuck:<sessionId>", rule, until}`. While `now < until`, the row is left out of
  the list and the badge and is shown on the Snoozed tab with its return time and **Show
  now**. If the session stalls under a **different rule** before `until`, the row returns at
  once. A change of fingerprint within the same rule does not bring it back. When `until`
  passes, the row returns if the stall persists.
- **Dismiss.** It writes its own `attention_dismissals` row per session and rule: item id
  `stuck:<sessionId>:rule:<kind>`, occurrence `forever`. `attention_dismissals.item_id` is
  unique, so one row per rule is what lets each rule's dismissal stand. Dismissing rule B
  after rule A writes a second row and leaves A's untouched, so neither rule returns for that
  session, whatever the stall's details become. A rule never dismissed surfaces normally. A
  Stuck row is hidden when its session holds a rule row for the stall's kind, or when the
  legacy `stuck:<sessionId>` row matches kind plus fingerprint, so dismissals stored before
  the flag keep working. The rule rows are deleted when the session is evicted
  (`session_remove`).
- **Storage.** Snoozes need a return time, which `attention_dismissals` cannot hold. They go
  in a new table, `attention_snoozes(item_id PRIMARY KEY, rule TEXT, until INTEGER,
  snoozed_at INTEGER)`, created beside its upgrade path in `src/server/db.ts` with the next
  schema number. New routes, `GET` and `POST /api/attention/snoozes` and
  `DELETE /api/attention/snoozes/:itemId`, take their bodies through `parseBody`. A session
  holds at most one snooze, keyed `stuck:<sessionId>`, so a newer snooze replaces an older
  one. That loses nothing: a snooze hides only the rule it names, and any other rule shows
  the row at once. A snooze change broadcasts the existing
  `attention_dismissals_changed` event, which windows already refetch on, so every window
  agrees.
- **Expiry.** No timer and no browser clock is added. The daemon already brings snoozed
  questions back with a sweep, `ReviewManager.startSnoozeClock`, which runs once at startup
  and then every `SNOOZE_SWEEP_MS` (15 s) and emits `review_upsert` for each question it wakes
  (`src/server/reviews.ts:59-64`, `:736-759`). It sweeps rather than timing each snooze because
  a timer measures process time, and a laptop that slept would hold the reminder. The same
  sweep also deletes the `attention_snoozes` rows whose `until` has passed and, when it
  deleted any, broadcasts `attention_dismissals_changed`. Every window refetches its snoozes
  on that event, so a persisting stall leaves Snoozed and its row and action count return
  within one sweep, with no other event. **Show now** clears a snooze through the same
  function, so it takes the same path. The daemon figures (section 9) invalidate on the same
  event.
- **Test seam.** Two daemon launch settings let a browser spec wait out an automatic expiry
  in seconds, following `MISSION_WORKFLOW_SWEEP_MS` and `MISSION_RETRO_SCAN_MS` in
  `e2e/fixtures/daemon.ts`. `MISSION_SNOOZE_SWEEP_MS` sets the sweep's interval (default
  15 s). `MISSION_ATTENTION_SNOOZE_DELAY_MS`, when set, replaces the chosen preset's length for
  Stuck snoozes. Both are read once at launch and never from a browser request, and only a
  spec's `daemonEnv` sets them.

### 7. Reports: listed by default, with a Dismiss that sticks

- **Listed by default.** Under the flag, reports are listed while the **Reports** category is
  on, which is the default. Report mutes silence notifications only: a muted agent's reports
  are still listed. The mute control's description changes to say so under the flag.
- **Dismiss.** The report row gains **Dismiss** beside **Mark read**. It writes an
  `attention_dismissals` row keyed `report:<rootId>` with occurrence `forever`. Keying on the
  replacement chain's `root_id` means a later `replaces` version stays hidden as well. The
  report stays unread and keeps its state in its session's conversation. A new report
  without `replaces` is a different root, so it appears normally.
- **Neutral count.** It counts unread reports that are not dismissed.

### 8. Keyboard and focus

- **The binding.** Add an `inbox` action to `ACTIONS` with the default chord `i`. It is
  rebindable and gated by the flag. Add the chord to `test/keybindings.test.ts`'s producible
  events list. `i` is free everywhere. There is no xterm in the web app, and Electron's
  DevTools uses Alt+Cmd+I.
- **What `i` does.**
  - It toggles: with Inbox closed it opens; with Inbox topmost it closes. Like every bare key
    it is suppressed while typing (`isTypingTarget`), while another overlay is open (the
    overlay stand-down), and in the composer.
  - With a conversation open, it targets that session as `e` does, reusing
    `reviewChordTarget`, and opens with section 5's session-targeted order: the session's
    first pending item, else the top row. With no conversation open, it opens as the mark does,
    with the untargeted order.
  - `e` is unchanged.
- **Focus on open.** Under the flag there is one focus target at each width, whichever
  selection the open chose (a deep link, the asked-for question or a fallback):
  - **Full width:** the selected list row, scrolled into view, so `j`, `k` and the arrow
    keys work at once.
  - **Below the stacking width,** where the selected entry's pane fills the Inbox: that
    pane, and `j` and `k` still step.
  - **No question heading takes focus under the flag.** Today the Inbox focuses the heading
    of the focused session's first question; that stays only with the flag off.
  - **Nothing to select.** When there is no row to select, no selection is made, so the
    stacking rule shows the list rather than the pane. Focus goes to the list ("Inbox
    items"), which shows the empty message, at every width.
- **Focus on close.** Escape, `i` or the close button return focus to the opener through
  `Overlay`'s existing focus return: the mark when it was clicked, or the element that had
  focus when `i` was pressed. When a click inside Inbox navigates away (a checkout link, or
  **Opens elsewhere ↗**), focus goes to the destination, not back to the mark.
- **Screen readers.** The badge change is announced politely through the mark's accessible
  name, not a live region. A count change every few seconds would be noise.

### 9. One fold, computed in the daemon too (D2)

The operator chose to compute the badge in the daemon, so the tray and dock are right even with
no dashboard window open.

**Move the fold into `src/shared/inbox/`.** This is browser-safe code, so it may not import
`node:` modules (Oxlint `no-restricted-imports`) or React. The move:

- `foldAttention`, `AttentionItem`, `INBOX_SECTION_ORDER`, the dismissal-key helpers and the
  new `inboxFigures` move out of `src/web/lib/attention.ts`.
- The tone part of `stateDisplay` that the fold reads moves out of `src/web/lib/format.ts`.
- The pure parts of `src/web/lib/async-questions.ts` move: `questionAgentStatus`,
  `questionWait`, `stoppedOnQuestions`, `asQuestionAgent`, `pausedResidentSessionIds`. Its
  React context stays in the web layer.
- `inboxStalls` and the Stalled-section membership it depends on move. That membership is
  `stalledInOrder` over the column order, which moves with the column functions in the next
  item.
- `orderSessions`, `fleetColumns`, `fleetColumnOf` and the new `boardColumnCounts` move out of
  `src/web/lib/fleet-order.ts`, together with `pipelineSessionDisplay`.
- `src/web/lib/attention.ts` and `fleet-order.ts` re-export from `@shared/inbox`, so web
  imports do not churn.
- The move is behaviour-preserving. Existing tests (`attention-inbox`, `fleet-order`,
  `attention-pill-invariant`, `pipeline-attention`) run unchanged against the shared module.

**The daemon computes the figures.**

- A new `src/server/inbox-figures.ts` assembles the same inputs the dashboard folds, from
  state the daemon already owns:
  - live sessions from the registry;
  - pending `reviews`, filtered the same way as `answerableReviews`;
  - resident runs, ensemble summaries, pipeline runs and commissions, tasks and session
    control requests;
  - stalls;
  - reports, with read state;
  - `attention_dismissals`, `attention_snoozes` and the `inbox.categories` setting;
  - the inputs the Board's ordering reads, because Stuck rows leave out the stalls Idle's
    Stalled section draws (`stalledDrawn`, `src/web/App.tsx:3124`). Those inputs are the
    drawer placement of residents, pinned residents, held sessions, awaitings, the blocked
    placement, pipeline commissions and runs. All of them are daemon state or UI config. The
    daemon orders the placed fleet without the browser-only search filter, exactly as
    `stalledDrawn` does when a search is active.
- It calls `foldAttention` and `inboxFigures`, plus `boardColumnCounts` for `need you` and
  `working`.
- It recomputes on the events that change those inputs, coalesced to one computation per
  tick. Ensemble decisions and stuck finalizations are read from ensemble summaries, whose
  every change the registry already emits as `ensemble_upsert` or `ensemble_remove`
  (`src/server/registry.ts:2721-2728`). The counts listener does not hear them today
  (`:1525-1540`), so Phase 4 adds both to it.
- A snooze's expiry reaches it as an event, with no timer of its own. The question sweep
  emits `review_upsert` when it wakes a question, and the same sweep emits
  `attention_dismissals_changed` when it clears an expired Stuck snooze (section 6). Both are
  in the invalidation list, so a row that returns from a snooze raises the tray and dock
  figure even when nothing else changes and no dashboard window is open.
- `MissionReport.counts` gains `inbox: { asks, blocking, stillWorking, unreadReports, held }`.
  That extends the existing `/api/report/counts` route and the `REPORT_COUNTS_EVENT` stream.
- **The daemon's own held state.** The daemon reads `attention_dismissals` from its own
  SQLite, so a browser that cannot fetch them does not make the daemon held. If the daemon's
  own read throws, it computes from the held fold (`foldWhileDismissalsUnknown`) as the
  browser does, sets `held: true`, and the tray tooltip says the Inbox is held. Otherwise
  `held` is `false`.
- `DAEMON_PROTOCOL_CAPABILITIES` gains a capability, so the tray can tell an older daemon from
  a figure of zero.

**Tray and dock (Electron main).** While the flag is on and the daemon advertises the
capability, a desktop count handler with no `electron` import turns each counts event into the
tray title, the tooltip and the dock badge. `tray.ts` passes it the tray and `app.dock`, and
re-renders when `inbox.asks` or `inbox.held` changes as well as on the session counts it
watches today (`src/main/tray.ts:148-152`), so the held tooltip appears and clears even when
every count stays the same:

- The tray title shows `inbox.asks`.
- The macOS dock badge (`app.dock.setBadge`) shows the same figure, and clears at zero.
- The tray tooltip reads "6 to answer · 3 need you · 5 working".

Without the capability, the tray keeps today's `needsYou`. `tray-counts.ts` extends its Zod
schema with the optional `inbox` object.

**One source, checked.** The dashboard keeps folding locally for its rows, with the same
shared functions. A unit test feeds one fixture to the daemon assembler and to the browser's
fold inputs and asserts identical figures. Two e2e checks chain the daemon figure to the
mark, so neither depends on which phase merges first:

- The daemon-figures spec asserts that `/api/report/counts` `inbox.asks` equals the Inbox's
  **To answer** tab count. Both phases keep that tab.
- The title-bar spec asserts that the mark's total, read from its accessible name, equals
  the same tab count.

These compare action totals, never displayed strings: above 99 the mark shows `99+` while the
tray and dock show the full number. Each surface's display rule has its own test.

Parity is promised only while neither surface is held. When the dashboard is held and the
daemon is not, the two figures can differ: the mark shows the dashed held state and its
held badge, while the tray and dock keep the daemon's full figure, which counts every
pending ask from the daemon's own state. Each surface names its own state in its tooltip, so
the operator sees which figure is held. They agree again once the browser's read succeeds.

The daemon-figures spec also subscribes to the daemon's `/events` stream, as the tray does,
with no dashboard window open. It observes the `REPORT_COUNTS_EVENT` that carries the new
`inbox.asks` after a snooze and again after its automatic expiry.

### 10. Data flow

```mermaid
flowchart LR
  MCP["request_input / request_plan_decisions<br/>(sessions and residents)"] --> R[(reviews)]
  R --> EV[SSE events]
  ST[stalls, dialogs, control requests, reports] --> EV
  DS[(attention_dismissals + attention_snoozes)] --> EV
  SET[inbox.categories setting] --> EV
  EV --> F["@shared/inbox: foldAttention + inboxFigures (browser)"]
  F --> M["Inbox mark: amber asks + neutral reports"]
  F --> I["Inbox split view"]
  EV --> C["@shared/inbox: boardColumnCounts (browser)"]
  C --> B["need you / working bubbles"]
  C --> BD[Board columns + ask dots]
  R --> DF["daemon inbox-figures.ts: same shared functions"]
  ST --> DF
  DS --> DF
  SET --> DF
  DF --> RC["/api/report/counts + REPORT_COUNTS_EVENT"]
  RC --> T["tray title + dock badge"]
```

## Tests and verification (for the implementation)

- **Unit (`test/`):**
  - `inboxFigures` arithmetic: the blocking and still-working split, a session with 2
    questions and 1 form counting 3, pipeline rows counting 1, snoozed rows counting 0, and
    each category turned off removing exactly its rows and figure.
  - Reports and attribution: an amber session with no row besides a report shows as Waiting
    on you. Turning Reports off removes the report row and lowers `unreadReports`, and leaves
    the Waiting on you row and `asks` unchanged.
  - The `inbox.categories` schema defaults every key to `true`, and seeding the Reports
    category from `alerts.reportsInInbox` works.
  - The shared-module move: the existing fold and column tests pass unchanged against
    `@shared/inbox`, and the module imports neither `node:` nor React.
  - The daemon assembler and the browser fold produce identical figures for one fixture.
  - With an injected `now`, the snooze sweep deletes only expired Stuck snoozes and
    broadcasts `attention_dismissals_changed` once. With the stall persisting and no other
    event, the browser fold over the refetched snoozes shows the row again and its badge
    rises by one, and the daemon's `inbox.asks` rises by one too.
  - `tray-counts` accepts counts with and without `inbox`, and the tray falls back without the
    capability.
  - The desktop count handler, fed `report_counts` frames through `startTrayCounts` with a
    stubbed dock: a positive `inbox.asks` sets the dock badge, and zero, an omitted `inbox` or
    unavailable counts clear it. A change of `inbox.asks` alone updates the badge, and a
    change of `inbox.held` alone, with identical counts, shows and then clears the held
    tooltip.
  - With a Stuck snooze active, turning Stuck off removes it from the Snoozed entries and the
    `snoozed` figure and leaves its stored reminder unchanged; turning Stuck on restores both.
  - The settings inventory tests: `test/session-settings-inventory.test.ts`,
    `test/typed-settings-owners.test.ts` and `test/mcp-settings.test.ts`.
  - `boardColumnCounts` against `fleetColumns` for every placement, including frozen
    sessions, drawer residents and filters.
  - The invariant: `asks >=` the Needs you sessions holding a counted action, in every
    configuration, and `asks >= need you` with every category on and nothing snoozed or
    dismissed, both over known dismissals. A held fixture, with a Needs you session holding a
    pending question and one control request on another session, gives `asks` 1, the control
    request alone, while the question's session still counts in `need you`, and the
    `need you` tooltip names the hold. The question alone gives a held `asks` of 0, against 1
    over known dismissals.
  - The daemon's held state: when its dismissals read throws, `inbox` carries the held fold's
    figures and `held: true`, and the desktop tooltip says the Inbox is held.
  - Attribution: an amber Needs you session whose only action is a Stuck row gives `asks` 1.
    Snoozing the row gives `asks` 0 with no `session_blocked` row, and `need you` is unchanged.
    Dismissing it for its rule does the same. Expiry with the stall persisting gives `asks` 1
    again. With the flag off, the same dismissed fixture gives `total` 1, today's lapse: the
    count contract's named Stuck difference (section 3).
  - The same contract on a session that is not amber: its only item is a Stuck row, so `asks`
    and today's `total` are both 1. Snoozing the row, or dismissing it for its rule after its
    fingerprint changes, gives `asks` 0 while the flag-off `total` stays 1.
  - Daemon invalidation for ensemble rows: an `ensemble_upsert` that adds a pending decision,
    with no session, task or pipeline event, sends a `REPORT_COUNTS_EVENT` whose `inbox.asks`
    is one higher, and an `ensemble_remove` lowers it again.
  - Stuck snooze returns (time passes, or a different rule fires) and the rule-scoped dismiss,
    including two rules dismissed in turn on one session, both of which stay hidden.
  - Report dismissal by root id, across `replaces`.
  - The `attention_snoozes` migration on an existing database.
  - The keybinding round-trip for `i`.
  - `initialSplitKey`'s two orders: a session-targeted open whose review id is no longer
    listed, on a session with nothing else pending and with a report open, selects the top
    row, not the report; the same entries opened untargeted select the open report's row.
    With the open report as the only listed row, the session-targeted open selects it through
    the top-row rung. A session whose only pending item is a control request, listed below
    another session's question, opens on its control request's row, not the top row.
  - The question-heading focus: with the flag on, no heading is marked for focus on open in
    any case above; with the flag off, the focused session's first question is, as today.
  - Tooltip coverage for the mark.
  - Display rules from the same `asks`, each surface on its own. The mark's amber badge is
    hidden at 0, shows 1 to 99 as is and `99+` above 99, and its accessible name gives the
    full total. The tray title and dock badge are empty at 0 and show the full number
    otherwise. At 100 asks the mark shows `99+` and its name says 100; the tray shows `100`.
  - The mark's zero states: zero asks and two unread reports give an all-track ring, no
    amber badge and a neutral `2`; zero asks and zero unread reports give no badges.
  - The mark while dismissals are unavailable: a dashed track in every case. One held control
    request and no reports gives an amber `1` and no neutral badge; no control request and
    two unread reports gives no amber badge and a neutral `2`; neither gives no badges.
- **E2E (`e2e/specs/`, new `inbox-rules.spec.ts`, `inbox-title-bar.spec.ts` and
  `inbox-daemon-figures.spec.ts`):**
  - With the flag on, the mark shows `6` and `2`, and its accessible name reports the
    blocking and still-working split.
  - With nothing to answer and one unread report, the mark draws an all-track ring with no
    amber badge and a neutral `1`, and its accessible name still reports the unread report.
  - The Needs you header's ask dots match that split.
  - Clicking it opens Inbox. `i` opens it, closes it, and returns focus to the opener.
  - `i` stands down while typing: in the conversation composer and in an Inbox answer field,
    it types the letter and Inbox neither opens nor closes. With another dialog topmost, `i`
    leaves that dialog open with focus where it was, and Inbox does not open.
  - `i` in a conversation selects that session's first pending item. With a task session's
    question listed first and a second session's only ask a control request below it, `i` in
    the second session's conversation selects and focuses the control request's row.
  - The fallback at both widths: in the conversation of a session whose only ask was just
    answered, with a report expanded there and another session's question pending, `i`
    selects and focuses the top row at full width. Below the stacking width the pane fills
    the Inbox with the top row's entry and holds focus, and the list behind it has that row
    selected. Neither width selects the open report, and no question heading holds focus.
  - Nothing to select, at both widths: with nothing listed, opening Inbox at 1400 px and at
    700 px puts focus on the "Inbox items" list, which shows the empty message, and closing it
    returns focus to the opener.
  - The card flag, drawer ask row and conversation Answer open Inbox on the item.
  - Routing: a session and a resident each file a `request_input` question and a
    `request_plan_decisions` form. All four are rows on **To answer**, each is answered from the
    Inbox pane, and each answer removes only its own row and lowers the badge by one.
  - Exact selection: with a resident's question and plan form pending on the same session, the
    form's own Answer opens Inbox at full width with the form's row selected and focused.
    Answering it leaves the question pending and lowers the badge by one.
  - With no Board filter and no drawer residents, the bubbles equal the column headers. With
    a Board search that hides a Needs you session, `need you` keeps the whole-fleet count, the
    header pill drops, and the tooltip adds "(the Board is filtered)".
  - Stuck snooze and dismiss behave as above. With the test seam from section 6, the Inbox open
    and the stall persisting, a snooze expires on its own. With no click, reload or other
    event, the row leaves Snoozed and returns to the list, and the **To answer** tab count and
    the badge each rise by one. **Show now** does the same on demand.
  - Report Dismiss survives a `replaces`.
  - With one pipeline row listed, turning **Pipelines** off in Settings removes it and lowers
    the **To answer** tab count and the amber badge by one each; the unread count is unchanged.
  - Reports and Waiting on you: an amber session that only the Waiting on you fallback claims
    (no question, parked menu, control request or other row of its own) posts a report. The
    Waiting on you row is listed for it before the toggle. Turning Reports off removes the
    report row and lowers the unread count, while that Waiting on you row, the **To answer**
    tab count and the amber badge stay.
  - The mark's total, read from its accessible name, equals the **To answer** tab count.
  - Held dashboard, live daemon: with the browser's dismissals request failing, as
    `attention-inbox-dismiss.spec.ts` routes it, and a question pending, the mark shows the
    dashed held state without counting the question, and the `need you` tooltip names the
    hold. Once the daemon figures are present too, `/api/report/counts` still counts the
    question with `held: false`; the phased plan's final verification owns that check.
  - `inbox-daemon-figures.spec.ts`: `/api/report/counts` `inbox.asks` equals the **To
    answer** tab count. With no dashboard window, the `/events` stream delivers a
    `REPORT_COUNTS_EVENT` whose `inbox.asks` drops by one on a snooze and rises by one on its
    automatic expiry.
  - With the flag off, the title bar is unchanged.
  - `topbar-one-row.spec.ts` stays green.
  - The new spec does not open a new modal, so `expectContentClearsBorder` is not required.
    Inbox is the existing overlay.
- **Docs:**
  - `docs/attention-and-alerts.md`: the Inbox mark, the figures, Inbox categories, Stuck
    snooze and report Dismiss.
  - `docs/ui.md`: the `i` key.
  - `docs/feature-flags.md`: the flag entry.
  - `docs/session-settings-inventory.md`: the setting.
  - `docs/ui.md`: the new **Inbox** Settings category.
  - `docs/desktop-and-packaging.md`: the tray and dock figure.

## Out of scope

- Moving `report_blocker`, `report_awaiting` or file comments into Inbox. They are waits on
  others or document review, not operator asks.
- Changing Alerts and Away mode: what notifies is unchanged.
- Adding more title-bar bubbles than `need you` and `working`.
