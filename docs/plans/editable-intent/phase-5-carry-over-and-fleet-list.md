# Phase 5: carry-over and the fleet-wide list

Part of [`phased-plan.md`](phased-plan.md). Source: [`plan.md`](plan.md) sections 7 and 8.

## Outcome

A new conversation for a task starts from the task's last applied intent, unless the task's
saved prompt was edited more recently. Under Settings, Foreman, an **Intent changes** list shows
the newest 100 intent changes applied without the operator's click, other than opening seeds,
across all sessions, with Diff, Revert and a link to the session's Intent tab.

## Entry criteria and dependencies

Phase 1 merged. Uses the change log, contracts C2, C4, C8, C10 and C11, `editIntent`'s revert, the line
differ, the Intent tab's reveal request, and `tasks.intent_edited_at`. Phase 2 is not required
and may merge before or after.

## Scope

- The carry-over seed and its notice.
- How the first instruction of a carried-over conversation is handled.
- The fleet-wide read route and its ledger.

## Non-goals

No schema version (C5). The task's saved prompt is never rewritten. No new revert rule: the
ledger uses C11.

## Repository findings

- The first objective is seeded in `Registry.captureAcceptedPrompt` (`src/server/registry.ts`)
  when the conversation has none, and `openingPrompt` is recorded there.
- `Registry.taskForSession(sessionId, cwd)` resolves a session's task.
- The refiner forces `initial` on revision 1 (`refine` in `src/server/goal/refiner.ts`), which
  would overwrite a carried objective with the first message (finding F6).
- A dispatched task's own prompt is recognised by the launch marker's fingerprint
  (`launchEchoFingerprint`, used by `isSeededLaunchEcho`).
- The Foreman settings ledger sits outside the panel's tabs in
  `src/web/components/ForemanSettingsPanel.tsx`, drawn with `ConsoleTable` from
  `src/web/components/settings-console.tsx`. Its read is capped on the server
  (`GET /api/foreman/episodes`).
- A new searchable anchor needs an entry in `SETTINGS_CONTROLS`
  (`src/shared/settings-controls.ts`, which supports `featureFlag`) and, outside the tabs, in
  `OUTSIDE_TABS` in `test/foreman-settings-tabs.test.ts`.
- `test/settings-console.test.ts` builds a `ForemanState` fixture, so a field added to that
  state changes its fixtures.

## Implementation steps

1. **Queries** in `src/server/db.ts`: `newestTaskIntentChange(taskId, exceptNoteKey)`, the
   newest row for the task from another conversation whose origin is not a stop-asking origin;
   and `recentUnclickedIntentChanges(limit)`, rows with `clicked = 0` and an origin other than
   `opening`, newest first.
2. **Carry-over.** In `captureAcceptedPrompt`, when the conversation has no objective, the
   preview is on and the session has a task: read `newestTaskIntentChange`. If that row is
   newer than the task's `intentEditedAt`, or than the task's creation when it was never
   edited, seed the objective from the row's text through `applyIntentChange` with origin
   `carry_over`, actor `daemon`, unclicked, and send the intent notice (C4), which queues behind the
   session's first turn. `openingPrompt`
   still records the first instruction verbatim. Otherwise seed as today.
3. **The first instruction.** Add `Registry.intentCarriedOver(noteKey)`: true when the
   conversation's first log row has origin `carry_over`. For such a conversation:
   - when the first instruction is the task's own dispatched prompt (the launch fingerprint
     matches), resolve revision 1 as steering with a rationale starting `Carried over:` and no
     model call, because the timestamps already decided the carried intent is newer;
   - otherwise the refiner classifies revision 1 as a later instruction against the carried
     objective, and does not force `initial`.
4. **Read route.** `GET /api/intent-changes`, behind the flag, returns
   `recentUnclickedIntentChanges(100)` with each row's session name and whether the
   row can be reverted: its session is live and C11 holds for it.
5. **Ledger.** `src/web/components/IntentChangesLedger.tsx`, mounted in
   `ForemanSettingsPanel.tsx` below the Decisions ledger when the flag is on, under the anchor
   `foreman/intent-changes`. It keeps its own polling read, so `ForemanState` is unchanged. It
   follows the ledger contract in `docs/agent-guides/change-contracts.md` ("Ledger tables"):
   `ConsoleTable`, a strip tile per origin group typed by a `Record`, an empty-filter
   sentence, and paging. Each row shows time, session, origin, and the instruction; opens
   Diff; reveals the session's Intent tab when the session is live; and offers **Revert**
   where the read says the row can be reverted, through the edit route. A `carry_over` row is a
   conversation's first row, has no previous text and is not revertible.
6. **Settings search.** Add the `SETTINGS_CONTROLS` entry with the flag and the `OUTSIDE_TABS`
   entry.
7. **Docs.** `docs/sessions.md` (carry-over), `docs/foreman.md` (the list),
   `docs/session-settings-inventory.md` if the search entry requires it, and the carry-over
   seed in the contract section's callers (C10).

## Data and compatibility

- No schema change. `tasks.intent_edited_at` is null for a task never edited since phase 1,
  and the task's creation time is used then.
- With the preview off there is no carry-over and no list. Rows logged while it was off appear
  in the list when it is turned on.
- A carried-over seed is an unclicked change: it appears in the list.

## Tests and verification

- `test/`: carry-over ordering (row newer than the prompt edit, prompt edit newer, never
  edited, no earlier conversation, a session with no task, preview off); the first instruction
  (dispatched prompt resolved as steering with no model call; a different first message
  classified, not forced `initial`); `openingPrompt` verbatim; the read route (cap, filter,
  flag off); `test/foreman-settings-tabs.test.ts`, `test/settings-search.test.ts`,
  `test/settings-console.test.ts`.
- `e2e/specs/intent-changes-ledger.spec.ts`: seed unclicked rows with `withDaemonDb`
  (`e2e/fixtures/daemon-db.ts`), open Settings, Foreman, find the **Intent changes** heading,
  filter by a tile, open a row's Diff. A second scenario drives a live fake session to an
  unclicked change and reverts it from the list.
- `e2e/specs/intent-carry-over.spec.ts`: edit a session's intent, start a second conversation
  for the same task, and see the Intent tab open on the edited text with History's first row
  reading carried over, and an **Intent notice** in the conversation.
- Commands as in phase 1.

## Merge and exit criteria

- Target 6 of `plan.md` holds. The list shows unclicked rows of each origin the spec seeds;
  the rows target 4 names appear in it once phase 2 has merged.
- Targets 7 and 8 still hold.

## Downstream handoff

Nothing later depends on this phase.

## Cross-phase audit record

- 2026-12-10, first draft. Against phase 1: the column this phase reads is written from phase
  1 (C5), so this phase can merge beside phase 2 without a schema version.
- 2026-12-10, against phase 2: a first instruction classified `replace` in a judged session
  files a card when phase 2 is merged and applies as `replace_auto` when it is not. Both are
  correct for the code that is present, so either merge order works.
- 2026-12-10, final audit: the list's filter excludes `opening` seeds, and `plan.md` section 1
  was revised to say so.
- 2026-12-10, after the independent review: revert follows C11, so a `carry_over` row is not
  revertible, and the carry-over notice queues behind the first turn.
