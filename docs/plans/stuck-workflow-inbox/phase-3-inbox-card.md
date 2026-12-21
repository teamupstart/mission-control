# Phase 3: Workflow runs Inbox card

## Outcome

Every run with a verdict appears as one card in the Attention Inbox, in a new **Workflow runs**
category. The card carries its moves, needs no yes/no confirmation, and counts once in to
answer, Need You, the tray and the dock. It leaves the moment the verdict clears, whoever moved
the run. The parked-run Stuck row gives way to the card, and Idle's Stalled card points at it.

## Entry criteria

Phase 2 has merged: the moves builder, `publishable`, `cancel-and-publish` and attribution.

## Scope

- **Fold:** a `workflow_run` kind and a `workflowRuns` category.
- **Figures and dismissals:** inbox figures, dismiss and snooze for the row.
- **The card.** `WorkflowRunCard.tsx`.
- **Settings controls:** for the category and for `inbox.workflowRuns.stallMinutes`.
- **Stuck and Idle handoff:** in `src/shared/stall.ts` and `StalledTileFacts.tsx`.
- **E2E specs.**

**Non-goals:** notifier, alerts, the Away digest, the headless pane.

## Repository findings

- **Fold.**
  - `foldAttention` (`src/shared/inbox/fold.ts`) takes no runs today.
  - `INBOX_SECTION_ORDER`, `INBOX_CATEGORY_OF_KIND` and `attentionDismissalKeys` are
    compile-checked, so every new kind must be added to all three.
  - `pipeline_halt` is the model: a run-level row with verbs and a dismissal occurrence.
- **Figures.** `computeInboxFigures` (`src/server/inbox-figures.ts`) receives `workflowRuns`
  only for held sessions. Its inputs are built in `registry.inboxFiguresInputs()`.
- **Categories.**
  - The list is in `src/shared/inbox/categories.ts`.
  - Copy and controls are in `src/shared/settings-controls.ts`.
  - The owner adapter is `uiField("inbox.categories.<id>")` in
    `src/server/session-settings-owners.ts`.
  - Defaults are in `src/shared/protocol.ts`.
  - UI files: `InboxSettingsPanel.tsx`, `src/web/lib/inbox-categories.ts` and
    `src/web/lib/uiCache.ts`.
- **Snoozes.** `ATTENTION_SNOOZE_RULES` (`src/shared/protocol.ts`) is Stuck-only.
- **Evidence input.** `WorkflowEvidenceComposer` and `useWorkflowEvidenceDraft`
  (`src/web/workflows/WorkflowEvidenceComposer.tsx`) are already reused outside the Runs page,
  in `WorkQueue.tsx`.
- **Session moves.** Continue and Tell it to push use `POST /api/sessions/:id/inbox-message`
  (`src/web/lib/stall-actions.ts`).

## Implementation steps

1. **Fold.**
   1. Add `workflowRuns` to `AttentionInput`.
   2. Add the kind `workflow_run` `{id: "workflow-run:<runId>", run, attention, moves}`.
   3. Order it after `session_reviews`. Hard, owed and failed rows sort before stall rows, and
      oldest `since` first within a class.
   4. Claim the run's session from the `session_blocked` backstop.
   5. Its dismissal key is `{itemId: row.id, occurrence: attention.stopKey}`.
   6. Category `workflowRuns`.
   7. Emit only while the flag is on.
2. **Figures.** Pass `workflowRuns` into the fold from `computeInboxFigures` and from the web
   call sites in `App.tsx`. Keep `total >= need you`, and extend
   `attention-pill-invariant.test.ts` to cover it.
3. **Snooze.** Append `workflow-run` to `ATTENTION_SNOOZE_RULES`. The list is append-only and
   the rule's identity is the `stopKey`. A snooze is released when the run ends, and forgotten
   on session eviction alongside `stuck:<sessionId>`.
4. **The card.** `src/web/components/WorkflowRunCard.tsx`, drawn by `AttentionInbox.tsx` and the
   split view.
   - **Content:** the workflow and session name, the repository (for multi-repository tasks),
     the cause sentence, and the round budget. For a stall, the card renders the elapsed time
     from `attention.since` on its own clock. The verdict carries no duration.
   - **Moves:** each move is a button.
     - **Grant** shows a count stepper inline.
     - **Fresh capture** expands `WorkflowEvidenceComposer` inline.
     - **Links** open Settings.
     - **Open run** opens the run in the Runs page.
     - **Remind me later** and **Dismiss** are always present.
     - No yes/no confirmations (R2.3).
   - **Requests:** each move calls the move's `request` with `surface: inbox`. The cancel move
     sends `{requestId}` only. Its label comes from `publishable`, and the server makes the
     final publish decision.
   - **Errors:** an error stays under the card until the next action, as on `StuckCard`.
   - **Accessibility:** use role and label names only.
5. **Settings.**
   - The `inbox-workflowRuns` category control, with copy in `INBOX_CATEGORY_COPY`.
   - The stall threshold control (minutes, 5 to 240) in Settings > Inbox.
   - Update `docs/session-settings-inventory.md`.
6. **Stuck and Idle (R1.7).**
   - In `src/shared/stall.ts`, a `workflow-parked` stall is not raised for a run that carries
     `attention` while the flag is on.
   - `StalledTileFacts.tsx` shows "In your Inbox" with a link that opens the Inbox on that card.
7. **Docs.** In `docs/attention-and-alerts.md`:
   - add a "Workflow runs (preview)" section;
   - update the Stuck parked-run handoff;
   - replace "There is no Cancel on any inbox card" with the workflow card exception;
   - add the category to Inbox categories.

## Tests and verification

- **Unit:**
  - fold order, category filtering, backstop claiming, the dismissal occurrence and snooze
    listing;
  - figures from `computeInboxFigures`;
  - stall suppression in `stall.ts`.
- **`renderToStaticMarkup`:** the card's move set for hard, owed, stall and failed rows, and the
  relabel.
- **E2E** in `e2e/specs/inbox-workflow-runs.spec.ts`, using `e2e/fixtures/round-limited-run.ts`
  and `e2e/fixtures/daemon-db.ts`, with no tokens:
  - a blocked run's card appears;
  - Grant from the card withdraws the card, and the Inbox mark's figure drops;
  - a Runs-page Resubmit on another seeded run withdraws its card;
  - Cancel and open PR leaves the card and detaches the binding;
  - Dismiss hides the card, and a new stop shows it again;
  - a stall card appears for a run left in `waiting_for_pr` through SQL. The daemon is
    started with Phase 1's `MISSION_WORKFLOW_STALL_MS` set to a few seconds, and the session
    stays idle. `Session.lastActivity` is in memory only, so the spec waits rather than ages it;
  - the inline composer region calls `expectContentClearsBorder`;
  - in Settings > Inbox, turning the Workflow runs category off hides the card and drops the
    Inbox mark's figure, and turning it on restores both;
  - the stall threshold control is visible in Settings > Inbox and its saved value persists
    across a reload.
- Update affected specs (`inbox-stuck*`, `idle-stalled*`) for the handoff.
- Commands:
  - the focused unit files;
  - `npm run build`;
  - `npx playwright test e2e/specs/inbox-workflow-runs.spec.ts` plus the updated specs;
  - typecheck, lint and konsistent.

## Exit criteria

With the flag on, every inventory class shows a card with the right moves, and every external
move withdraws it within one publication. The counts agree across the Inbox, the title bar and
the tray. With the flag off, nothing renders.

## Downstream handoff

Phase 4 relies on these and must not change them:

- the card existing, as the replacement for the agent's ask;
- the `workflowRuns` category;
- the snooze rule.

Phase 4 owns the alert control's placement in Settings > Inbox, beside this phase's controls.

## Cross-phase audit

- Checked against Phase 2's move shape (`input`, `link`, `request`) and Phase 1's `stopKey`.
- Phase 5 edits other sections of `docs/workflows.md`. This phase edits only
  `docs/attention-and-alerts.md` and the settings inventory, so they merge in either order.
- Revision 3: the E2E spec covers the category toggle and the stall threshold control. The card
  renders the stall's elapsed time from `since`.
