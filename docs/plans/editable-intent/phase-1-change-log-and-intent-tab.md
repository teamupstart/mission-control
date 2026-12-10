# Phase 1: change log and Intent tab

Part of [`phased-plan.md`](phased-plan.md). Source: [`plan.md`](plan.md) sections 1, 2, 3, 8,
9 and 10.

## Outcome

With the `editable-intent` preview on, an operator opens a session's Intent tab (second, after
Conversation), reads the intent as a document, edits it in a large text box and saves. History
shows each change (the newest 100) with its origin and a **your click** or **no click** tag, with Diff and
Revert. The session is sent an intent notice. Every objective change by any path writes one
log row, with the preview on or off.

## Entry criteria and dependencies

None. This is the first phase.

## Scope

- The change log and the single writer (contracts C1, C2).
- `operatorConfirmedAt` and `operatorConfirmedVersion` on the Goal.
- The edit and read routes, the edit's `mctl` door, and the desktop click label (C7, C9).
- The intent notice and the `intent` turn origin (C4).
- The preview flag (C8).
- The Intent tab, its chord, the Goal line link and the Foreman drawer summary.
- `tasks.intent_edited_at`, written here and read in phase 5 (C5).
- The contract section "Who may change a Goal's objective".

## Non-goals

Proposal cards, holds, stop-asking and session tools (phase 2). Anything about workflow runs
(phase 3). Foreman (phase 4). Carry-over and the fleet-wide list (phase 5). The edit route does
not close an open proposal here, because proposals do not exist yet; phase 2 adds that.

## Repository findings

- Objective writers today: `captureAcceptedPrompt` (seed), `resolveGoal` (refiner),
  `prepareConfirmedAmendment` (relayed amendment, builds the Goal by hand and bypasses
  `mergeGoal`), all in `src/server/registry.ts`. `acceptGoalObjective` never names `objective`.
- `mergeGoal` persists through `upsertSessionGoal`, `upsertSessionGoalWithSteering` or
  `upsertSessionGoalWithSteeringNotes` in `src/server/db.ts`. The two steering forms open
  `BEGIN IMMEDIATE` unconditionally. `upsertTask` shows the `isTransaction` pattern to copy.
- Goal rows are deleted only by `pruneSessionGoals`, reached from `Registry.pruneGoals`.
- `reviewOperatorActor` is a local const in `src/server/routes.ts`. `mctl` cannot pass it
  (finding F1).
- `TurnOrigin` is in `src/shared/types.ts`. Adding a value touches `ORIGIN_LABEL` in
  `src/web/lib/find.ts` (exhaustive), `SCOUT_PROMPT_ORIGINS` in
  `src/server/scouts/prompt-context.ts` (persisted, append only) and `AUTOMATED_ORIGINS` in
  `src/server/injections.ts` (not compiler checked).
- A daemon turn is sent with reserve, send, then confirm or release
  (`src/server/skills/reload.ts` is the shortest example; transport is `injectPromptForRuntime`
  in `src/server/sdk/deliver.ts`).
- Tabs come from `detailTabs()` in `src/web/lib/detailTabs.ts`, consumed only by
  `src/web/components/layouts/ConsoleDetail.tsx`. `featureVisit` there takes a `FeatureId` from
  `src/shared/telemetry-sources/experience.ts`, so the new tab id must be mapped or appended.
- `ActionId` in `src/shared/keyboard-settings.ts` is append only, defaults must be unique, and
  an `ActionDef` can name a `featureFlag`. Chords are dispatched in `src/web/App.tsx`.
- `GoalLine` in `src/web/components/session-bits.tsx` has no click handler and is mounted in
  three places. `IntentSummary` is in `src/web/components/ForemanDrawer.tsx`.

## Implementation steps

1. **Shared names.** Create `src/shared/intent.ts` per C1. Add `EDITABLE_INTENT_FLAG_ID` and
   its preview entry to `src/shared/feature-flag-registry.ts`. Add `operatorConfirmedAt` and
   `operatorConfirmedVersion` to `SessionGoal`, and `intent` to `TurnOrigin` with its three
   companions above (label **Intent notice**; member of `AUTOMATED_ORIGINS`).
2. **Schema.** In `src/server/db.ts` add `session_intent_changes` with the columns in `plan.md`
   section 1, indexes on `(note_key, created_at)`, `(task_id, created_at)` and
   `(clicked, created_at)`, the two `session_goals` columns and `tasks.intent_edited_at`. Bump
   the schema version with its numbered comment. Extend `SessionGoalRow`, `rowToGoal` and
   `upsertSessionGoal`. Add `insertSessionIntentChange`, `loadSessionIntentChanges(noteKey,
   limit)` and `markIntentNotice(id, status)`. Delete a conversation's task-less rows in
   `pruneSessionGoals` and a task's rows in `deleteTask`.
3. **Transactions.** Make the three Goal upserts join an open transaction (F3).
4. **The writer.** Add `prepareIntentChange` and `applyIntentChange` (C2). Route the three
   existing writers through them with these origins: seed `opening` (actor `daemon`); refiner
   `initial` `opening`, `amend` `amend_auto`, `replace` `replace_auto` (actor `classifier`);
   a refiner verdict whose only objective difference is the handoff line `handoff_update`;
   relayed amendment `relayed_amendment` (source `relayed`, actor `human`, surface `desktop`,
   clicked). `prepareConfirmedAmendment` keeps its persist and publish split by returning the
   prepared change. A write that leaves the objective text equal writes no row.
5. **Task timestamp.** In `prepareUpdate` in `src/server/tasks.ts`, set `intentEditedAt` when
   the patch changes the saved prompt's text.
6. **Notice.** `src/server/intent/notice.ts`: `sendIntentNotice(sessionId, text, changeId?)`
   (C4), and in `src/shared/intent.ts` the text for a changed intent: a fixed lead, the
   version and the intent. A busy session gets the notice queued behind its current turn, the
   way the composer queues a message (`src/server/pending-turns.ts`). When the session cannot
   be messaged at all, or the paste does not land, release the reservation and record
   `skipped`; otherwise record `sent`.
7. **Edit service.** `src/server/intent/edit.ts`: `editIntent(registry, sessionId, input, by)`
   implementing the answers and writes in `plan.md` section 2, including the 409 while a
   handoff instruction is pending. `input` is `{ objective, expectedObjectiveVersion }` or
   `{ revertChangeId, expectedObjectiveVersion }`. A revert follows C11 and restores
   that row's previous text with origin `revert`. An edit and a revert are clicked changes:
   each sets the operator-confirmed fields, then sends the notice. With the preview on, the
   accept route also sets the operator-confirmed fields when its caller passes the operator
   test (C9).
8. **Routes.** Move the operator test to a shared helper (C9). Add `GET` and
   `PUT /api/sessions/:id/intent` behind the flag, with bodies parsed through
   `src/server/http-body.ts` and schemas in `src/shared/protocol.ts`. The read returns
   `{ goal, history, opening, steering }` (C6). Add `intentClick` to the click schema and its
   matcher, and consume it to set `surface` (C7). Add `GET` and
   `POST /dispatch/tasks/:taskId/intent` in `src/server/home-dispatch/routes.ts`, resolving the
   task's session and calling `editIntent` with actor and surface `mctl`. Follow C10 for the routes.
9. **Line differ.** `src/shared/line-diff.ts`: a pure function over two strings returning kept,
   added and removed lines.
10. **Intent tab.** Add `intent` to `DetailTabId`, second in `detailTabs()`, filtered out in
    `ConsoleDetail.tsx` when the flag is off. Append an `ActionId` with an unused default chord
    and the flag, and dispatch it in `App.tsx` through a one-shot reveal request like the
    scouts tab's. New `src/web/components/IntentView.tsx` with its own read hook (F13),
    refetching when the Goal's version or revisions change: the intent through `Markdown`, the
    version and last change, **Edit** and **Save intent**, History with tags, Diff and Revert,
    and the opening request and steering notes read-only. While the Goal is reconciling, offer
    **Accept intent as is** through the existing accept route. When the text being saved drops the
    line `Automatic handoff: operator only` (`GOAL_OPERATOR_HANDOFF_ONLY`) that the current
    intent has, show an inline warning that saving lifts the hold. The check is a function in
    `src/shared/intent.ts`, which phase 2 reuses for the card's box.
11. **Links.** `GoalLine` takes an optional handler; `ConsoleDetail.tsx` passes one that
    reveals the tab when the flag is on. With the flag on, `IntentSummary` becomes a summary
    with a link to the tab. With it off both are unchanged.
12. **Docs.** `docs/sessions.md` (Goal, tab chords), `docs/feature-flags.md`,
    `docs/glossary.md`, `docs/headless-mode.md` (the door), and the section "Who may change a
    Goal's objective" in `docs/agent-guides/change-contracts.md`, rewritten around the writer
    with the callers that exist after this phase.

## Data and compatibility

- One schema version adds one table and three nullable columns. An existing database upgrades
  with no backfill: old Goals have no history rows, and History says so.
- `origin` values and the new `ActionId` are persisted identifiers and are append only.
- Nothing is written to disk outside SQLite.

## Tests and verification

- `test/`: a new writer test (one row per origin, none for an unchanged objective, `mergeGoal`
  throws without metadata, persist joins an open transaction); extend
  `test/session-goals.test.ts`, `test/goal-refiner.test.ts`, `test/session-control.test.ts`
  (relayed amendment logs one row) and `test/prompt-authorship.test.ts` (an `intent` turn opens
  no revision); an edit route test modelled on `test/goal-accept-http.test.ts` for each answer,
  the 403 callers and the flag off; an upgrade test seeded at the previous schema version;
  retention (task deleted, Goal pruned) and the 100-row cap; the notice (`sent`, queued for a
  busy session, `skipped` for one that cannot be messaged); the `desktop` and `browser`
  surface labels; `intentEditedAt` set by a prompt edit and not by other task edits; the
  `/dispatch` door (the `mctl` actor is logged with surface `mctl`, a home session is
  refused); `test/foreman-reads-goal.test.ts` (after an edit the Goal Foreman reads carries
  the new text and a new episode key); the revert rule in C11; the accept route setting the
  operator-confirmed fields for an operator only; `test/detail-tabs-ladder.test.ts`,
  `test/keybindings.test.ts`, `test/feature-flags.test.ts`,
  `test/outcome-ledger-migration.test.ts` (it pins the schema version).
- `e2e/specs/intent-tab-edit.spec.ts`: with the flag on, the tab is second; edit and save;
  History shows version 2 tagged **your click**; the conversation shows an **Intent notice**;
  an unclicked change (a fake classifier `amend`, added to `e2e/fixtures/fake-claude.mjs` if no
  marker fits) shows **no click** and reverts. With the flag off the tab is absent.
- Commands: the focused files with the loader in `AGENTS.md`, then `npm run typecheck`,
  `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, `npm run test:e2e`.

## Merge and exit criteria

- Targets 1, 7 and 8 of `plan.md` hold for every path that exists after this phase.
- With the flag off, no dashboard difference and no refused call that worked before.
- The contract section and the docs above match the code.

## Downstream handoff

Later phases may rely on C1, C2 (including the persist and publish split), C4 (including
`markIntentNotice`), C6 to C11, on `editIntent` as the one edit path, and on `IntentView.tsx`
as the place Intent tab sections are added. They must not add a second
INSERT into the log, call the Goal upserts with a new objective outside the writer, or send an
`intent` turn except through `sendIntentNotice`.

## Cross-phase audit record

- 2026-12-10, first draft. Checked against `plan.md`: the edit route's "an open proposal is
  closed" bullet is delivered in phase 2, stated in Non-goals here and in phase 2's steps.
- 2026-12-10, after phase 2: added `markIntentNotice` and the persist and publish split to the
  handoff, which phase 2's card answers need.
- 2026-12-10, after phase 5: `tasks.intent_edited_at` confirmed as written here and read only
  in phase 5; the revert rule is stated once in C11 and reused by phase 5.
- 2026-12-10, after the independent review: the notice queues for a busy session, the accept
  route's two additions are stated, and tests were added for the door, the notice status, the
  surface label and the task timestamp.
