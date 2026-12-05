# Phase 3: Title-bar Inbox mark

Source: `docs/plans/inbox-title-bar/plan.md` (sections 2, 3, 4, 5 and 8), plus `phased-plan.md`.

## 1. Outcome

With `inbox-title-bar` on, the title bar ends in the **Orbit ring** Inbox mark:

- Its ring is amber for blocking asks and blue for questions whose agent is still working.
- It carries an amber total badge and a neutral unread-reports badge.
- Clicking it, or pressing `i`, opens the existing attention inbox.

`to answer`, `snoozed` and `to read` leave the pulse. `need you` and `working` are counted
by the Board's own column rule over the whole fleet. The Needs you column header shows one dot
per ask. The board card flag, the Residents drawer ask row and the conversation's Answer button
open Inbox on that item instead of ReviewModal.

## 2. Entry criteria

Phase 2 has merged. That provides the flag, the categories, the snoozes, and the
`inboxFigures` snoozed count.

## 3. Scope

**In scope:**

- The mark component and its placement.
- Removing the three segments under the flag.
- Bubbles from `boardColumnCounts`.
- The Needs you ask dots.
- The `inbox` keybinding.
- The `focusItem` deep link.
- Rerouting the entry points.
- Focus behaviour.
- The reworded invariant and the `need you` tooltip.
- Docs and e2e.

**Non-goals:**

- Deleting ReviewModal or the old segments (deferred to default-on).
- Daemon figures and the tray (Phase 4).
- Changes to the ensemble dossier's inline card, which is kept.

## 4. Repository findings

- `FleetPulse` and `PulseStat` are in `src/web/components/Topbar.tsx:385-571`. The action
  cluster's last group is `tb-tools` (`:304`), which ends with `AlertBar`. Props are wired at
  `src/web/App.tsx:5250-5263`. `summarize()` is at `App.tsx:6170`.
- The inbox opens with `setInbox({ focusSessionId })` (`App.tsx:3391`, `:4613`, `:5257`).
  `AttentionInbox` accepts `focusSessionId` (`AttentionInbox.tsx:150-197`).
- ReviewModal is opened through `setReviewSessionId`:
  - the conversation's `onOpenReviews` (`App.tsx:4012`);
  - the Residents drawer's `openResidentReview` (`App.tsx:2521`);
  - the review chord (`App.tsx:4864`);
  - the card flag, which reaches it through the fleet's card callbacks.
- The keybinding registry is `ACTIONS` in `src/shared/keyboard-settings.ts`. `review` (`e`) is
  at `:188-193`, and the handler is at `App.tsx:4607-4614`. `reviewChordTarget` is in
  `src/web/lib/review-shortcut.ts`.
- The Board column header is in `src/web/components/layouts/BoardView.tsx`, with the
  `.board-col-key` slot beside **Needs you**. The collapsed strip is in
  `session-bits.tsx:2825-2845`.
- `Overlay` returns focus to its opener (`src/web/components/Overlay.tsx:332-356`).
- The Inbox list already holds one row per question. `inboxSplitEntries` expands a
  `session_reviews` item, which carries all of a session's pending reviews, into one row per
  review, keyed `review:<reviewId>`, with a position such as "2 of 2"
  (`src/web/lib/inbox-split.ts:123-138`). `initialSplitKey` (`:246-263`) picks the focused
  session's first question row. It takes no review id.
- The Inbox has one layout. The `inbox-split` preview is retired
  (`src/shared/feature-flag-registry.ts:178`), and `AttentionInbox` always renders
  `InboxSplitView` with `initialSplitKey`'s result (`AttentionInbox.tsx:360-412`). Below about
  800 px the same view stacks: while an entry is selected its pane fills the Inbox
  (`is-detail`, `src/web/styles.css:8507-8508`), with a "‹ Inbox" back button to the list
  (`InboxSplitView.tsx:35`, `:68-69`, `:191`, `:216`). So both widths show one selection.
- `AttentionInbox`'s `initialQuestionId` (`AttentionInbox.tsx:196-210`, `:497`) is not a
  layout. It names the question whose heading in the pane takes focus on open, and it is
  found by its own lookup of the focused session's first review, apart from
  `initialSplitKey`. Focus otherwise follows the selection in the list only while the list
  holds focus (`InboxSplitView.tsx:153-158`), and the pane takes focus when a settled entry
  moves the selection on (`:113-117`). The stacking rule hides the list with `display: none`
  while the pane fills the Inbox (`styles.css:8507-8508`), so the selected row then has no
  layout box and cannot take focus.
- The conversation draws each question as an `AskedQuestionCard` with its own Answer
  (`src/web/components/TranscriptPanel.tsx:1515`). Its `onAnswer` is `() => void`, wired to
  `view.onOpenReviews(session.id)` (`src/web/components/layouts/ConsoleDetail.tsx:1009`), so
  today the card's own review id is dropped.
- A resident's ask is filed on `/mcp/reviews` with the resident session's workspace, as
  `e2e/specs/residents-needs-you.spec.ts:90-101` does for `request_input`. `postCachePlan`
  (`e2e/fixtures/voice-cards.ts:58`) files a `plan-decisions` form the same way. Each session's
  `pendingReviews` (`src/shared/types.ts:898`) counts its pending asks.
- These guards are affected:
  - `test/tooltip-coverage.test.ts`;
  - `test/keybindings.test.ts`;
  - `test/attention-pill-invariant.test.ts`;
  - `e2e/specs/topbar-one-row.spec.ts`;
  - `e2e/specs/attention-pills-agree.spec.ts` (with the flag off it must stay green);
  - see `.agents/memory/topbar-page-segment-guards.md`. The mark is not a page segment, so
    `library.spec.ts` keeps its count.

## 5. Implementation steps

1. **`InboxMark`** (`src/web/components/InboxMark.tsx`) is a `<button>` inside `<Tooltip>`,
   drawn to source-plan section 2:
   - a 30 px inline SVG ring on the `--border` track, with an amber arc of
     `blocking / asks` from 12 o'clock and a blue arc for the rest;
   - an inbox-tray glyph;
   - an 18 px amber badge at the top-right (`99+` cap), and a smaller neutral badge at the
     bottom-right for unread reports;
   - each badge follows its own count. At zero asks the ring is all track and the amber badge
     is hidden. The neutral badge follows the unread-reports count alone, so it still shows
     while reports are unread. Only when both counts are zero are there no badges;
   - while dismissals are unavailable, a dashed amber track in place of the arcs, with a
     tooltip and accessible name that say the inbox is held. This changes only the ring.
     Both badges keep the rule above, applied to the held fold (`foldWhileDismissalsUnknown`,
     `src/web/lib/attention.ts:770`), which still lists session control requests and reports.
     So the amber badge shows the held control requests and the neutral badge the unread
     reports, each only when its count is above zero, as today's `to answer` and `to read`
     segments do while the inbox is held.

   The ring and badges are `aria-hidden`. The accessible name is, for example, "Inbox, 6 to
   answer, 4 blocking, 2 still working, 2 unread reports". The tooltip names the key, using
   the current chord through `formatChord`. The accessible name always gives the full total,
   so 100 asks read "Inbox, 100 to answer" while the badge shows `99+`.
2. **Placement.** Under the flag, render `InboxMark` as the last child of `.topbar-actions`,
   after the `tb-tools` group, and never compact it. Drop the `to answer`, `snoozed` and
   `to read` `PulseStat`s and the `inbox unavailable` segment, whose state moves into the mark.
   With the flag off, nothing changes.

   Because the `to answer` segment goes, update Phase 2's `e2e/specs/inbox-rules.spec.ts` in
   this phase. Its title-bar `to answer` assertions (Pipelines off, Reports off, automatic
   expiry, Show now) read the mark's action total instead, through its accessible name. For
   Reports off, that total is unchanged while the unread count drops. Its **To answer** tab
   assertions stay, so the category and expiry coverage survives.

   Phase 4's `e2e/specs/inbox-daemon-figures.spec.ts` needs no migration: it compares the
   daemon's figure with the **To answer** tab, which this phase keeps.
3. **Figures.**
   - In `App.tsx`, compute `inboxFigures(attention, …)` once.
   - Compute `boardColumnCounts` over the placed fleet without the search filter, with drawer
     residents included, using the same order inputs as `stalledDrawn`.
   - Under the flag, `need you` is the Needs you column's own count and `working` is the
     Working column's count, frozen sessions included.
   - The `need you` tooltip says what is counted. It adds "(the Board is filtered)" when a
     search is active. When a Needs you session holds no counted amber action, it names the
     cause from the fold's inputs: a row in a category that is off ("1 is waiting on a
     pipeline, which your Inbox categories leave out"), only a snoozed item ("1 has only a
     snoozed item") or only a dismissed item ("1 has only a dismissed item"). A report is never
     named, because it is never an action.
   - While dismissals cannot be read, the tooltip names the hold in place of those causes,
     for example "Your Inbox is held until your dismissals can be read, so its asks are not
     counted yet", because the held fold counts only session control requests.
4. **Needs you ask dots.**
   - In `BoardView.tsx`'s Needs you header, beside the pill, draw one 6 px dot per ask held by
     the column's sessions, from the per-session split `inboxFigures` returns: amber for
     blocking, blue for still working.
   - Draw at most 8 dots, then `+n`.
   - The dots are `aria-hidden`, and the header's accessible text adds "N asks".
   - The collapsed strip is unchanged.
5. **Keybinding.**
   - Add `inbox` to `ACTIONS`, with default `i`, the label "Open Inbox", and the flag as its
     gate. Add the chord to `test/keybindings.test.ts`'s producible events list.
   - In the window handler, `inbox` toggles. When the inbox overlay is topmost it closes;
     otherwise, in a conversation, it opens on the session `reviewChordTarget` would choose,
     as a session-targeted open (step 6). With no conversation open, it opens untargeted, as
     the mark does.
   - It sits behind the same overlay and typing stand-downs as `review`. `e` is unchanged.
6. **The `focusItem` deep link.**
   - Extend the inbox state to `{ focusSessionId, focusItemId? }`, where `focusItemId` is a
     review id.
   - Give `initialSplitKey` an options argument, `{ focusReviewId?, sessionTargeted? }`, and
     two orders. Every open uses exactly one.
     - **Session-targeted** (`sessionTargeted: true`), set under the flag by `i` in a
       conversation, the card flag, the drawer ask row and the conversation's Answer:
       1. the row keyed `review:<focusReviewId>`, when one is passed and it is listed;
       2. the focused session's first pending item: its first listed row that holds an
          action, of any kind (a question, a session control request, a parked menu, a
          Waiting on you or a Stuck row), matched by the row item's `session.id`. A report or
          a snoozed row never is one;
       3. the top row.

       The open report's row gets no rung of its own, and there is no pinned report, because
       only a notification pins one. So an Answer whose question was answered meanwhile, on a
       session with nothing else pending, opens on the top row even while a report is open, as
       source plan section 5 states. When the open report is itself the top row, for example
       the only row listed, rung 3 selects it like any other row.
     - **Report-driven or untargeted** (`sessionTargeted` unset), used by a notification, the
       mark, `i` with no conversation open, `e`, and every open with the flag off: today's
       order, unchanged. A notification's pinned report, then the focused session's first
       question when one is passed (only `e` passes one), then the open report's row, then
       the top.

     Step 1 of the session-targeted order is an exact key match on the row `inboxSplitEntries`
     already builds per review, so a session holding several pending asks opens on the one
     asked for, never on its first.
   - **One selection at every width.** Under the flag, `AttentionInbox` computes the chosen
     key once and passes it to `InboxSplitView`, which shows it at full width and, below the
     stacking width, as the pane that fills the Inbox. The selected question is the one the
     chosen `review:<reviewId>` key names, at both widths, so it follows every rung of both
     orders and can never be an ask the list did not select.
   - **Where focus lands on open,** under the flag: one target at each width, owned by
     `InboxSplitView`, for every selection including a fallback.
     - **Full width:** the selected list row (`role="option"`, `aria-selected="true"`) is
       scrolled into view and focused, and the pane shows its entry.
     - **Below the stacking width:** the pane fills the Inbox with the selected entry and
       takes focus, as it already does when a settled entry moves the selection on.
       "‹ Inbox" shows the list with the same row selected.
     - **Which one applies.** On open, `InboxSplitView` focuses the selected row when it has
       a layout box, and the pane when the stacking rule has hidden the list. It reads the
       layout the CSS produced, with no second width check.
     - **No question-heading focus under the flag.** `AttentionInbox` passes no
       `initialQuestionId` under the flag, so no `titleRef` is attached and its focus effect
       does nothing (`AttentionInbox.tsx:196-210`, `:497`). A helper beside
       `initialSplitKey` returns that id: none with the flag on, and today's lookup of the
       focused session's first question with the flag off, which keeps today's heading
       focus unchanged.
     - **Nothing to select.** When there is no row to select, no selection is made, and the
       stacking rule shows the list rather than the pane at every width (`is-detail` needs a
       selected entry, `InboxSplitView.tsx:191`). `InboxSplitView` then focuses the list
       ("Inbox items", `tabIndex={-1}`), which shows the empty message, at both widths.
       `Overlay` gives focus to the dialog's first tab stop only when nothing inside already
       holds it (`Overlay.tsx:341-345`), so this target holds whatever control comes first.
7. **Entry points.** Under the flag:
   - `onOpenReviews` opens the Inbox instead of `setReviewSessionId`;
   - `openResidentReview` does the same;
   - the card flag's callback does the same;
   - the conversation's `AskedQuestionCard` Answer passes its own review id as `focusItemId`.
     `onAnswer` becomes `(reviewId: string) => void`, and `TranscriptPanel` and
     `ConsoleDetail` carry the id through to `onOpenReviews`. The card flag and the drawer ask
     row pass only the session.

   With the flag off, they keep opening ReviewModal. The ensemble dossier is untouched.
8. **Focus on close.** Rely on `Overlay`'s focus return to the mark or to the element focused
   when `i` was pressed. A click that navigates away from inside Inbox (a checkout link,
   **Opens elsewhere ↗**) moves focus to the destination.
9. **Invariant.** Update `attention-pill-invariant.test.ts` to source-plan section 4's one
   rule:
   - in every configuration, `asks >=` the number of Needs you sessions (column count)
     holding at least one counted amber action, with fixtures for a category off, a snoozed
     item, a dismissed item and an unread report;
   - with every category on and nothing snoozed or dismissed on a Needs you session,
     `asks >= need you`, with a pipeline-commission case added;
   - both over a fold that read the dismissals. While held, neither is promised: `asks` is
     the held fold's total, the session control requests. A held fixture, with a Needs you
     session holding a pending question and one control request on another session,
     asserts `asks` 1, the control request alone, while the question's session still counts
     in `need you`, and a `need you` tooltip that names the hold.
10. **Docs.**
    - `docs/attention-and-alerts.md`: the Inbox mark, figures and routing.
    - `docs/ui.md`: the `i` key and the title bar under the flag.

## 6. Compatibility

- This phase has no persisted changes.
- The keybinding id `inbox` is new and append-only.
- With the flag off, the render is identical to today's, so existing specs pass without edits.

## 7. Tests and verification

- **Unit tests:**
  - Static markup for `InboxMark`: zero, non-zero, `99+` and unavailable states, and the
    accessible name. The zero states are separate cases: zero asks with two unread reports
    gives an all-track ring, no amber badge and a neutral `2`; zero asks with no unread
    reports gives no badges. The unavailable state asserts both badges in three cases, each
    with a dashed track and a held accessible name: one held control request and no reports
    (amber `1`, no neutral badge); no control request and two unread reports (no amber badge,
    neutral `2`); and neither (no badges). The `99+` case uses 100 asks: the badge reads `99+`
    and the accessible name says 100 to answer.
  - The ring arc proportions.
  - The dots limited to 8 plus `+n`.
  - The keybinding round-trip.
  - Tooltip coverage.
  - The invariant, in both forms above, and its held case.
  - The `need you` tooltip names each cause (category off, snoozed, dismissed) and never a
    report, and while held names only the hold.
  - `need you` equals `boardColumnCounts` with frozen and drawer-resident fixtures.
  - `initialSplitKey` in `test/inbox-split.test.ts`, session-targeted: for a session holding a
    question and a plan form, a `focusReviewId` naming the form selects `review:<formId>`, not
    the question. An unlisted `focusReviewId` falls back to the session's first pending item. With
    the session holding nothing else and a report open, an unlisted `focusReviewId` selects the
    top row, not the open report's row. With the open report as the only listed row, the same
    open selects that report's row through the top-row rung. For a session whose only pending
    item is a control request, listed below another session's question row, the open selects
    `control-request:<id>`, not the top row.
  - `initialSplitKey`, report-driven or untargeted: a pinned report wins, and with no pinned
    report the open report's row is selected before the top, exactly as today.
  - The question-heading focus helper: with the flag on it returns no id for every case
    above, so no heading takes focus on open. With the flag off it returns the focused
    session's first question, as today.
- **E2E, new `e2e/specs/inbox-title-bar.spec.ts`.** Enable the flag through Settings → Feature
  flags, then check:
  - The mark shows the expected amber and neutral figures, and its accessible name gives the
    split.
  - **Zero asks, unread reports.** With nothing to answer and one unread report, the mark
    draws an all-track ring with no amber badge and a neutral `1`, and its accessible name
    still reports the unread report.
  - The mark's total, read from its accessible name, equals the Inbox's **To answer** tab
    count. Phase 4's spec ties that tab count to the daemon's `inbox.asks`. Both hold over
    known dismissals and compare totals, never the displayed badge.
  - **Held dashboard, live daemon.** Make the browser's `GET /api/attention/dismissals` fail,
    as `attention-inbox-dismiss.spec.ts` routes it, with a question pending. The mark shows
    the dashed track, no amber badge for the question, and a held accessible name, and the
    `need you` tooltip names the hold. Let the request succeed again: the mark returns to the
    full rule and its badge counts the question. It reads no daemon field. The daemon's
    `held: false` side belongs to the phased plan's final verification.
  - The Needs you dots match.
  - A click opens Inbox. `i` opens it and closes it, with focus back on the opener.
  - **`i` stands down while typing.** Focus the conversation composer and type `i`: the
    composer holds the letter, and no Inbox dialog opens. Open Inbox, focus a question's reply
    field and type `i`: the field holds the letter, and Inbox stays open on the same row.
  - **`i` stands down under another overlay.** Open **Dispatch an agent** and fill it as
    `overlay-escape-ownership.spec.ts` does, so its **Dispatch now** button is enabled, then
    focus that button without pressing it. Press `i`: the dialog stays open and topmost, focus
    is still on that button, nothing is dispatched, and no Inbox dialog opens.
  - **`i` selects the session's first pending item.** A task session files a `request_input`
    question. A second session asks for control with `request_session_control` through its
    MCP client, as `session-control-requests.spec.ts` does, and has nothing else pending, so
    its control request row is listed below the question. In the second session's
    conversation, `i` opens Inbox with the control request's row selected and focused.
  - **The fallback at both widths.** A resident files one `request_input` question, and a
    task session files another, so the top row is a question row and not a report. The
    resident posts a report. Open the resident's conversation, expand the report's entry
    card there so it is the report open on screen, and answer the resident's question through
    its review route, so the resident has nothing pending. Its card's Answer is then gone
    (`AskedQuestion.tsx:63`), so `i` in that conversation, a session-targeted open, is how
    the browser reaches this fallback; the unit tests cover an Answer's unlisted review id.
    - At 1400 px, press `i`. Inbox opens with the list's first row `aria-selected="true"`
      and focused, and that row is the task session's question, not the open report.
    - Close it and set the viewport to 700 px, as `inbox-split.spec.ts` does. Press `i`. The
      pane ("Selected item") fills the Inbox with the task session's question and holds
      focus, and its kind label names a question, not a report. No question heading holds
      focus at either width. "‹ Inbox" shows the list with that same first row selected.
  - **Nothing to select, at both widths.** With nothing pending and no reports, at 1400 px
    click the mark: Inbox opens with focus on the "Inbox items" list, which shows the empty
    message. Press Escape: focus returns to the mark. Set the viewport to 700 px and press
    `i`: the list holds focus with the empty message, and Escape returns focus to the element
    focused before.
  - The card flag, the drawer ask row and the conversation Answer each open Inbox on the item.
  - **Both request types from both origins.** A task session files a `request_input` question
    and then a `request_plan_decisions` form, and a resident does the same, each through
    `/mcp/reviews` as the fixtures above do. So each session holds two pending asks. All four
    are separate rows on the **To answer** tab, shown as "1 of 2" and "2 of 2" for their
    session, and the badge is 4 higher than before they were filed. Answer each from the Inbox
    pane: the question by typing a reply and sending it, the form by choosing an option for
    each decision and submitting.
    After each answer:
    - only that row leaves, and every other row stays;
    - the badge and the **To answer** tab count each drop by exactly one;
    - that session's `pendingReviews` from `/api/sessions` drops by one.
  - **Exact selection within a session.** A resident files a `request_input` question and then
    a `request_plan_decisions` form. Open the resident's conversation and click the form
    card's Answer, the second of its two cards. Inbox opens with the form's row selected
    (`aria-selected="true"`, "2 of 2") and, at the spec's full width, the row focused, and the
    pane shows the form's decisions, not the question. Answer the form. Its row leaves, the
    question's row is still listed and pending, the badge drops by one, and the resident's
    `pendingReviews` goes from 2 to 1.
  - With no Board search and no residents in the drawer, `need you` equals the Needs you
    header pill.
  - With a Board search that hides a Needs you session, `need you` keeps the whole-fleet count
    and does not drop, the header pill drops, and the `need you` tooltip adds "(the Board is
    filtered)".
  - With the flag off, `to answer` is present and no mark is drawn.

  Re-run `topbar-one-row.spec.ts`, `attention-pills-agree.spec.ts`, `inbox-split.spec.ts`,
  `review-shortcut.spec.ts`, the migrated `inbox-rules.spec.ts`, and
  `inbox-daemon-figures.spec.ts` when Phase 4 has already merged. Use no `data-testid`, and
  select by role and name.
- **Gates:** `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`,
  `npm run build`, `npm run smoke` and `npm run test:e2e`.

## 8. Exit criteria

- Every gate passes.
- With the flag on, the title bar matches source-plan section 2, and every entry point routes
  into Inbox.
- With the flag off, nothing changes.

## 9. Downstream handoff

Later work (the default-on promotion) relies on:

- `InboxMark`;
- the `inbox` action id;
- the `focusItemId` inbox state;
- the flag-gated entry-point switch, which is the one place ReviewModal retirement removes.

Phase 4 does not consume anything from this phase.

## 10. Cross-phase audit

- **Checked against Phase 1.** It uses `boardColumnCounts` with the shared `orderInputs`
  object, and the per-session split from `inboxFigures`.
- **Checked against Phase 2.** It reads categories and snoozes only through the fold. It adds
  no setting and no route. It migrates `inbox-rules.spec.ts`'s title-bar assertions to the
  mark, because it removes the segment they read.
- **Checked against Phase 4.** There are no shared files beyond read-only `@shared/inbox`, so
  either merge order is safe. The daemon's `inbox.asks` reaches the mark through the
  **To answer** tab count: Phase 4's spec asserts the daemon figure equals the tab, and this
  phase asserts the mark's total equals the tab. Neither spec reads a control the other phase
  removes, so neither needs migrating, whichever merges first.
